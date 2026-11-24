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
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
    },
    conversation: {
      findMany: vi.fn(),
    },
    favorite: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
  },
}));

import { GET as getConversations } from '@/app/api/conversations/route';
import { GET as getFavoris, POST as postFavoris } from '@/app/api/favoris/route';
import { GET as getListings, POST as postListings } from '@/app/api/listings/route';
import { db } from '@/lib/db';

describe('Securing Conversations, Favoris, and Listings APIs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // --- /api/conversations ---
  it('1. /api/conversations GET sans session renvoie 401', async () => {
    mockAuth.mockResolvedValue({ userId: null });
    const res = await getConversations();
    expect(res.status).toBe(401);
  });

  it('2. /api/conversations GET avec session renvoie UNIQUEMENT les conversations de l\'utilisateur authentifié', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_legit_connected' });

    vi.mocked(db.conversation.findMany).mockResolvedValue([
      {
        id: 'conv_1',
        listingId: 'listing_1',
        buyerId: 'user_legit_connected',
        sellerId: 'user_other',
        listing: { title: 'Peugeot 208', price: 9000, images: '["https://example.com/img.jpg"]' },
        messages: [{ content: 'Bonjour', receiverId: 'user_legit_connected', status: 'UNREAD' }],
        buyer: { name: 'Me', avatarUrl: null, isPro: false },
        seller: { name: 'Seller', avatarUrl: null, isPro: false },
        updatedAt: new Date(),
      } as any,
    ]);

    const res = await getConversations();
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(db.conversation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { buyerId: 'user_legit_connected' },
            { sellerId: 'user_legit_connected' },
          ],
        },
      })
    );
    expect(data[0].id).toBe('conv_1');
  });

  // --- /api/favoris ---
  it('3. /api/favoris GET et POST sans session renvoient 401', async () => {
    mockAuth.mockResolvedValue({ userId: null });

    const resGet = await getFavoris();
    expect(resGet.status).toBe(401);

    const reqPost = new Request('http://localhost:3000/api/favoris', {
      method: 'POST',
      body: JSON.stringify({ listingId: 'listing_1' }),
    });
    const resPost = await postFavoris(reqPost);
    expect(resPost.status).toBe(401);
  });

  it('4. /api/favoris POST utilise impérativement le userId de Clerk et ignore le body', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_legit_favoris' });

    vi.mocked(db.listing.findUnique).mockResolvedValue({ id: 'listing_123' } as any);
    vi.mocked(db.favorite.findUnique).mockResolvedValue(null);
    vi.mocked(db.favorite.findMany).mockResolvedValue([{ listingId: 'listing_123' }] as any);

    const req = new Request('http://localhost:3000/api/favoris', {
      method: 'POST',
      body: JSON.stringify({
        userId: 'user_victim_hacked', // Tentative d'usurpation
        listingId: 'listing_123',
      }),
    });

    const res = await postFavoris(req);
    expect(res.status).toBe(200);

    // Vérifie que l'enregistrement se fait bien sur user_legit_favoris
    expect(db.favorite.create).toHaveBeenCalledWith({
      data: {
        userId: 'user_legit_favoris',
        listingId: 'listing_123',
      },
    });
  });

  // --- /api/listings ---
  it('5. /api/listings POST sans session renvoie 401', async () => {
    mockAuth.mockResolvedValue({ userId: null });

    const req = new Request('http://localhost:3000/api/listings', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Voiture test',
        description: 'Description de test valide',
        price: 5000,
        category: 'Voitures',
        location: 'Paris',
      }),
    });

    const res = await postListings(req);
    expect(res.status).toBe(401);
  });

  it('6. /api/listings POST rejette si l\'utilisateur connecté est banni (403)', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_banned_123' });

    vi.mocked(db.user.findUnique).mockResolvedValue({
      id: 'user_banned_123',
      isBanned: true,
      isPro: false,
    } as any);

    const req = new Request('http://localhost:3000/api/listings', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Voiture test',
        description: 'Description de test valide',
        price: 5000,
        category: 'Voitures',
        location: 'Paris',
        sellerId: 'user_victim_not_banned', // Tentative d'échapper au ban
      }),
    });

    const res = await postListings(req);
    expect(res.status).toBe(403);
    expect(db.listing.create).not.toHaveBeenCalled();
  });

  it('7. /api/listings POST écrase impérativement le sellerId avec le userId de session', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_real_seller' });

    vi.mocked(db.user.findUnique).mockResolvedValue({
      id: 'user_real_seller',
      isBanned: false,
      isPro: false,
    } as any);

    vi.mocked(db.listing.create).mockResolvedValue({
      id: 'listing_new_1',
      title: 'Renault Clio 4',
      description: 'Très bon état général révisé',
      price: 6500,
      category: 'Voitures',
      location: 'Lyon',
      images: '[]',
      details: '{}',
      sellerId: 'user_real_seller',
      status: 'ACTIVE',
      createdAt: new Date(),
    } as any);

    const req = new Request('http://localhost:3000/api/listings', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Renault Clio 4',
        description: 'Très bon état général révisé',
        price: 6500,
        category: 'Voitures',
        location: 'Lyon',
        sellerId: 'user_forged_seller_id', // Tentative d'attribuer l'annonce à autrui
      }),
    });

    const res = await postListings(req);
    expect(res.status).toBe(201);

    // Vérifie que db.listing.create reçoit sellerId = user_real_seller
    expect(db.listing.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sellerId: 'user_real_seller',
        }),
      })
    );
  });

  // --- /api/listings GET : Protection contre la surcharge de status ---
  it('8. /api/listings GET force le statut ACTIVE pour tout appel non-admin, même si ?status=PENDING_REVIEW est passé', async () => {
    mockAuth.mockResolvedValue({ userId: 'user_regular_visitor' });
    vi.mocked(db.user.findUnique).mockResolvedValue({ role: 'USER' } as any);
    vi.mocked(db.listing.findMany).mockResolvedValue([]);
    vi.mocked(db.listing.count).mockResolvedValue(0);

    const req = new Request('http://localhost:3000/api/listings?status=PENDING_REVIEW');
    const res = await getListings(req as any);

    expect(res.status).toBe(200);
    // Vérifie que Prisma a été appelé avec status: 'ACTIVE' et NON PENDING_REVIEW
    expect(db.listing.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'ACTIVE',
        }),
      })
    );
  });
});
