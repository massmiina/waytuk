import { describe, it, expect, vi, beforeEach } from 'vitest';

// 1. Mock de @clerk/nextjs/server
const mockCurrentUser = vi.fn();
vi.mock('@clerk/nextjs/server', () => ({
  currentUser: () => mockCurrentUser(),
}));

// 2. Mock de @/lib/db
vi.mock('@/lib/db', () => ({
  db: {
    user: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
  },
}));

import { POST } from '@/app/api/auth/sync/route';
import { db } from '@/lib/db';

describe('/api/auth/sync API Route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // TEST 1 : Appel sans session Clerk -> 401
  it('1. Rejette avec 401 si aucun utilisateur Clerk n\'est connecté', async () => {
    mockCurrentUser.mockResolvedValue(null);

    const req = new Request('http://localhost:3000/api/auth/sync', {
      method: 'POST',
      body: JSON.stringify({ role: 'ADMIN' }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(401);
    expect(data.error).toContain('Unauthorized');
    expect(db.user.upsert).not.toHaveBeenCalled();
  });

  // TEST 2 : Appel avec role: 'ADMIN' dans le body par un utilisateur standard -> Ignoré, rôle reste USER
  it('2. IGNORE STRICTEMENT tout role "ADMIN" injecté dans le body et enregistre role: "USER"', async () => {
    mockCurrentUser.mockResolvedValue({
      id: 'user_malicious_hacker',
      fullName: 'Hacker User',
      imageUrl: 'https://example.com/avatar.png',
      primaryEmailAddressId: 'email_hacker_1',
      emailAddresses: [
        {
          id: 'email_hacker_1',
          emailAddress: 'hacker@attacker.com',
          verification: { status: 'verified' },
        },
      ],
    });

    vi.mocked(db.user.findUnique).mockResolvedValue(null); // Nouvel utilisateur
    vi.mocked(db.user.upsert).mockImplementation(async ({ update, create }: any) => ({
      id: 'user_malicious_hacker',
      role: update.role,
      isPro: false,
    } as any));

    const req = new Request('http://localhost:3000/api/auth/sync', {
      method: 'POST',
      body: JSON.stringify({
        id: 'user_victim_override',
        role: 'ADMIN', // Injection malveillante
        isPro: true,   // Tentative de vol de statut PRO
      }),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    // Vérifie que le rôle enregistré en base est USER et JAMAIS ADMIN
    expect(db.user.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user_malicious_hacker' }, // ID provient de Clerk, pas du body
        update: expect.objectContaining({
          role: 'USER', // role injecté ignoré
        }),
        create: expect.objectContaining({
          id: 'user_malicious_hacker',
          role: 'USER',
          isPro: false,
        }),
      })
    );
    expect(data.role).toBe('USER');
  });

  // TEST 3 : Utilisateur légitime présent dans ADMIN_EMAILS avec email vérifié par Clerk
  it('3. Attribue le rôle ADMIN uniquement si l\'email vérifié est dans ADMIN_EMAILS', async () => {
    process.env.ADMIN_EMAILS = 'yasmina.dzhv@gmail.com,dzhamayevtimur@gmail.com';

    mockCurrentUser.mockResolvedValue({
      id: 'user_admin_legit',
      fullName: 'Yasmina Dzhamayeva',
      imageUrl: 'https://example.com/admin.png',
      primaryEmailAddressId: 'email_admin_1',
      emailAddresses: [
        {
          id: 'email_admin_1',
          emailAddress: 'yasmina.dzhv@gmail.com',
          verification: { status: 'verified' }, // Vérifié !
        },
      ],
    });

    vi.mocked(db.user.findUnique).mockResolvedValue(null);
    vi.mocked(db.user.upsert).mockResolvedValue({
      id: 'user_admin_legit',
      role: 'ADMIN',
    } as any);

    const req = new Request('http://localhost:3000/api/auth/sync', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(db.user.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ role: 'ADMIN' }),
        create: expect.objectContaining({ role: 'ADMIN' }),
      })
    );
    expect(data.role).toBe('ADMIN');
  });

  // TEST 4 : Conflit d'adresse email existante (P2002) -> 409 Conflict
  it('4. Renvoie 409 Conflict si l\'adresse email est déjà rattachée à un autre compte en base', async () => {
    mockCurrentUser.mockResolvedValue({
      id: 'user_new_clerk_id',
      fullName: 'New User',
      imageUrl: null,
      primaryEmailAddressId: 'email_1',
      emailAddresses: [
        {
          id: 'email_1',
          emailAddress: 'already_taken@example.com',
          verification: { status: 'verified' },
        },
      ],
    });

    vi.mocked(db.user.findUnique).mockResolvedValue(null);
    const p2002Error = new Error('Unique constraint failed on the fields: (`email`)');
    (p2002Error as any).code = 'P2002';
    vi.mocked(db.user.upsert).mockRejectedValue(p2002Error);

    const req = new Request('http://localhost:3000/api/auth/sync', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(409);
    expect(data.code).toBe('EMAIL_ALREADY_EXISTS');
  });
});
