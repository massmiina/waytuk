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

  // TEST 7 : POST avec conversationId d'un tiers non participant -> 403 Forbidden
  it('7. POST avec conversationId d\'un tiers renvoie 403 Forbidden', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_intruder_999' });

    vi.mocked(db.conversation.findUnique).mockResolvedValue({
      id: 'conv_private_123',
      listingId: 'listing_1',
      buyerId: 'user_real_buyer',
      sellerId: 'user_real_seller',
    } as any);

    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: 'conv_private_123',
        content: 'Tentative d\'intrusion',
      }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(403);
    expect(data.error).toContain('Forbidden');
  });

  // TEST 8 : Réponse du vendeur dans une conversation existante -> 201 avec destinataire automatique
  it('8. Réponse du vendeur : le destinataire est déduit comme étant l\'acheteur (201)', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_real_seller' });

    vi.mocked(db.conversation.findUnique).mockResolvedValue({
      id: 'conv_exist_123',
      listingId: 'listing_1',
      buyerId: 'user_real_buyer',
      sellerId: 'user_real_seller',
    } as any);

    vi.mocked(db.$transaction).mockImplementation(async (callback: any) => {
      const txMock = {
        conversation: {
          update: vi.fn(),
        },
        message: {
          create: vi.fn().mockImplementation(({ data }: any) => {
            return Promise.resolve({
              id: 'msg_seller_reply',
              conversationId: data.conversationId,
              senderId: data.senderId,
              receiverId: data.receiverId,
              content: data.content,
            });
          }),
        },
      };
      return callback(txMock);
    });

    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: 'conv_exist_123',
        content: 'Oui la voiture est disponible',
      }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.senderId).toBe('user_real_seller');
    expect(data.receiverId).toBe('user_real_buyer'); // Déduit automatiquement !
  });

  // TEST 9 : receiverId falsifié dans le body d'une conversation -> ignoré au profit du vrai participant
  it('9. receiverId falsifié dans le body : est ignoré au profit de l\'autre participant', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_real_buyer' });

    vi.mocked(db.conversation.findUnique).mockResolvedValue({
      id: 'conv_exist_123',
      listingId: 'listing_1',
      buyerId: 'user_real_buyer',
      sellerId: 'user_real_seller',
    } as any);

    let recordedReceiverId: string | null = null;
    vi.mocked(db.$transaction).mockImplementation(async (callback: any) => {
      const txMock = {
        conversation: {
          update: vi.fn(),
        },
        message: {
          create: vi.fn().mockImplementation(({ data }: any) => {
            recordedReceiverId = data.receiverId;
            return Promise.resolve({
              id: 'msg_spoof_test',
              ...data,
            });
          }),
        },
      };
      return callback(txMock);
    });

    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: 'conv_exist_123',
        receiverId: 'user_hacker_impersonated', // Falsifié !
        content: 'Test anti-spoofing',
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(201);
    expect(recordedReceiverId).toBe('user_real_seller'); // Le receiverId falsifié a été ignoré
  });

  // TEST 10 : Le vendeur tente d'initier une conversation sur sa propre annonce (sans conversationId) -> 400
  it('10. Le vendeur ne peut pas initier une conversation à l\'envers sur sa propre annonce', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_seller_owner' });

    vi.mocked(db.listing.findUnique).mockResolvedValue({
      id: 'listing_1',
      sellerId: 'user_seller_owner',
    } as any);

    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        listingId: 'listing_1',
        content: 'Message du vendeur sans conversation existante',
      }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.error).toContain('vendeur ne peut pas initier');
  });

  // TEST 11 : Payload exact du front - Premier contact acheteur depuis annonce (listingId, receiverId, content) -> 201
  it('11. Front exact payload : Premier contact acheteur depuis annonce -> 201 Created', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_buyer_front' });

    vi.mocked(db.listing.findUnique).mockResolvedValue({
      id: 'listing_front_1',
      sellerId: 'user_seller_front',
    } as any);

    vi.mocked(db.conversation.findUnique).mockResolvedValue(null);

    vi.mocked(db.$transaction).mockImplementation(async (callback: any) => {
      const txMock = {
        conversation: {
          upsert: vi.fn().mockResolvedValue({ id: 'conv_created_from_front' }),
          update: vi.fn(),
        },
        message: {
          create: vi.fn().mockImplementation(({ data }: any) => {
            return Promise.resolve({
              id: 'msg_front_1',
              conversationId: data.conversationId,
              senderId: data.senderId,
              receiverId: data.receiverId,
              content: data.content,
            });
          }),
        },
      };
      return callback(txMock);
    });

    // Exact payload generated by sendMessage(listing.id, listing.sellerId, messageText)
    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        listingId: 'listing_front_1',
        senderId: 'user_buyer_front',
        receiverId: 'user_seller_front',
        content: 'Bonjour, ce véhicule est-il disponible ?',
      }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.senderId).toBe('user_buyer_front');
    expect(data.receiverId).toBe('user_seller_front');
    expect(data.conversationId).toBe('conv_created_from_front');
  });

  // TEST 12 : Payload exact du front - Réponse du vendeur depuis /messages/[id] (avec conversationId) -> 201
  it('12. Front exact payload : Réponse du vendeur depuis /messages/[id] avec conversationId -> 201 Created', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_seller_front' });

    vi.mocked(db.conversation.findUnique).mockResolvedValue({
      id: 'conv_front_123',
      listingId: 'listing_front_1',
      buyerId: 'user_buyer_front',
      sellerId: 'user_seller_front',
    } as any);

    vi.mocked(db.$transaction).mockImplementation(async (callback: any) => {
      const txMock = {
        conversation: {
          update: vi.fn(),
        },
        message: {
          create: vi.fn().mockImplementation(({ data }: any) => {
            return Promise.resolve({
              id: 'msg_seller_front_reply',
              conversationId: data.conversationId,
              senderId: data.senderId,
              receiverId: data.receiverId,
              content: data.content,
            });
          }),
        },
      };
      return callback(txMock);
    });

    // Exact payload generated by sendMessage(conversation.listingId, conversation.otherUserId, text, conversation.id)
    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        listingId: 'listing_front_1',
        senderId: 'user_seller_front',
        receiverId: 'user_buyer_front',
        content: 'Oui, toujours disponible !',
        conversationId: 'conv_front_123',
      }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.senderId).toBe('user_seller_front');
    expect(data.receiverId).toBe('user_buyer_front'); // Déduit côté serveur
    expect(data.conversationId).toBe('conv_front_123');
  });

  // TEST 13 : Payload exact du front - Réponse de l'acheteur depuis /messages/[id] (avec conversationId) -> 201
  it('13. Front exact payload : Réponse de l\'acheteur depuis /messages/[id] avec conversationId -> 201 Created', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_buyer_front' });

    vi.mocked(db.conversation.findUnique).mockResolvedValue({
      id: 'conv_front_123',
      listingId: 'listing_front_1',
      buyerId: 'user_buyer_front',
      sellerId: 'user_seller_front',
    } as any);

    vi.mocked(db.$transaction).mockImplementation(async (callback: any) => {
      const txMock = {
        conversation: {
          update: vi.fn(),
        },
        message: {
          create: vi.fn().mockImplementation(({ data }: any) => {
            return Promise.resolve({
              id: 'msg_buyer_front_reply',
              conversationId: data.conversationId,
              senderId: data.senderId,
              receiverId: data.receiverId,
              content: data.content,
            });
          }),
        },
      };
      return callback(txMock);
    });

    // Exact payload generated by sendMessage(conversation.listingId, conversation.otherUserId, text, conversation.id)
    const req = new Request('http://localhost:3000/api/messages', {
      method: 'POST',
      body: JSON.stringify({
        listingId: 'listing_front_1',
        senderId: 'user_buyer_front',
        receiverId: 'user_seller_front',
        content: 'Super, quand puis-je venir voir la voiture ?',
        conversationId: 'conv_front_123',
      }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.senderId).toBe('user_buyer_front');
    expect(data.receiverId).toBe('user_seller_front');
    expect(data.conversationId).toBe('conv_front_123');
  });
});
