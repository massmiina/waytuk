import { describe, it, expect, vi, beforeEach } from 'vitest';

// 1. Mock de @clerk/nextjs/server
const mockAuth = vi.fn();
vi.mock('@clerk/nextjs/server', () => ({
  auth: () => mockAuth(),
}));

// 2. Mock de @/lib/db
vi.mock('@/lib/db', () => ({
  db: {
    listing: {
      findUnique: vi.fn(),
    },
    conversation: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue({ isBanned: false }),
    },
    message: {
      findMany: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

import { GET, POST } from '@/app/api/messages/route';
import { db } from '@/lib/db';

describe('/api/messages API Route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // TEST 1 : GET sans session -> 401
  it('1. GET sans session renvoie 401', async () => {
    mockAuth.mockResolvedValue({ userId: null });

    const req = new Request('http://localhost:3000/api/messages?conversationId=conv_123');
    const res = await GET(req);

    expect(res.status).toBe(401);
  });

  // TEST 2 : GET d'une conversation par un tiers non participant -> 403
  it('2. GET d\'une conversation par un utilisateur non-participant renvoie 403 Forbidden', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_intruder_999' });

    vi.mocked(db.conversation.findUnique).mockResolvedValue({
      buyerId: 'user_legit_buyer',
      sellerId: 'user_legit_seller',
    } as any);

    const req = new Request('http://localhost:3000/api/messages?conversationId=conv_secret_123');
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(403);
    expect(data.error).toContain('Forbidden');
    expect(db.message.findMany).not.toHaveBeenCalled();
  });

  // TEST 3 : POST sans session -> 401
  it('3. POST sans session renvoie 401', async () => {
    mockAuth.mockResolvedValue({ userId: null });

    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({ listingId: 'list_1', receiverId: 'user_2', content: 'Hello' }),
    });
    const res = await POST(req);

    expect(res.status).toBe(401);
  });

  // TEST 3bis : POST par un utilisateur banni -> 403
  it('3bis. POST par un utilisateur banni renvoie 403', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_banned_sender' });
    vi.mocked(db.user.findUnique).mockResolvedValueOnce({ isBanned: true } as any);

    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({ listingId: 'list_1', receiverId: 'user_2', content: 'Hello' }),
    });
    const res = await POST(req);

    expect(res.status).toBe(403);
  });

  // TEST 4 : POST par un tiers qui tente de contacter quelqu'un d'autre que le vendeur de l'annonce -> 400/403
  it('4. POST avec receiverId invalide (qui n\'est pas le vendeur de l\'annonce) est rejeté', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_buyer_1' });

    vi.mocked(db.listing.findUnique).mockResolvedValue({
      id: 'listing_car_1',
      sellerId: 'user_real_seller_2',
    } as any);

    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        listingId: 'listing_car_1',
        receiverId: 'user_fake_target_3', // Mauvais vendeur !
        content: 'Bonjour',
      }),
    });
    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.error).toContain('doit être le vendeur');
  });

  // TEST 5 : Envoi de message nominal avec transaction atomique
  it('5. Envoi nominal : crée conversation et message dans $transaction et renvoie 201', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_buyer_1' });

    vi.mocked(db.listing.findUnique).mockResolvedValue({
      id: 'listing_car_1',
      sellerId: 'user_seller_2',
    } as any);

    // Mock de $transaction exécutant la callback interactive
    vi.mocked(db.$transaction).mockImplementation(async (callback: any) => {
      const txMock = {
        conversation: {
          upsert: vi.fn().mockResolvedValue({ id: 'conv_created_1' }),
          findUniqueOrThrow: vi.fn(),
          update: vi.fn(),
        },
        message: {
          create: vi.fn().mockResolvedValue({
            id: 'msg_1',
            content: 'Je suis intéressé par votre voiture',
            conversationId: 'conv_created_1',
            senderId: 'user_buyer_1',
            receiverId: 'user_seller_2',
          }),
        },
      };
      return callback(txMock);
    });

    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        listingId: 'listing_car_1',
        receiverId: 'user_seller_2',
        content: 'Je suis intéressé par votre voiture',
      }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.id).toBe('msg_1');
    expect(data.senderId).toBe('user_buyer_1');
  });

  // TEST 6 : Concurrence d'insertion (P2002 sur la clé unique composite) -> Réessaie la transaction entière
  it('6. Réessaie la transaction entière si un conflit P2002 avorte la première tentative', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_buyer_1' });

    vi.mocked(db.listing.findUnique).mockResolvedValue({
      id: 'listing_car_1',
      sellerId: 'user_seller_2',
    } as any);

    let transactionCallCount = 0;
    vi.mocked(db.$transaction).mockImplementation(async (callback: any) => {
      transactionCallCount++;
      if (transactionCallCount === 1) {
        // Tentative 1 : la transaction Postgres avorte sur un conflit d'unicité concurrent
        const p2002Error = new Error('Unique constraint failed on the constraint: `Conversation_listingId_buyerId_sellerId_key`');
        (p2002Error as any).code = 'P2002';
        throw p2002Error;
      }

      // Tentative 2 : le retry propre d'une transaction neuve réussit
      const txMock = {
        conversation: {
          upsert: vi.fn().mockResolvedValue({ id: 'conv_retry_success' }),
        },
        message: {
          create: vi.fn().mockResolvedValue({
            id: 'msg_retry_success',
            content: 'Message après retry propre',
            conversationId: 'conv_retry_success',
            senderId: 'user_buyer_1',
            receiverId: 'user_seller_2',
          }),
        },
      };
      return callback(txMock);
    });

    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        listingId: 'listing_car_1',
        receiverId: 'user_seller_2',
        content: 'Message après retry propre',
      }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.id).toBe('msg_retry_success');
    expect(data.conversationId).toBe('conv_retry_success');
    expect(transactionCallCount).toBe(2); // Prouve que la transaction entière a été réessayée
  });
});
