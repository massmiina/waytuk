import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { auth } from '@clerk/nextjs/server';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const { userId } = await auth();

    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized: Connexion requise' }, { status: 401 });
    }

    const favorites = await db.favorite.findMany({ where: { userId } });
    return NextResponse.json(favorites.map(f => f.listingId));
  } catch (error) {
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const { userId } = await auth();

    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized: Connexion requise' }, { status: 401 });
    }

    const user = await db.user.findUnique({ where: { id: userId }, select: { isBanned: true } });
    if (user?.isBanned) {
      return NextResponse.json({ error: 'Votre compte a été suspendu par un administrateur.' }, { status: 403 });
    }

    const body = await request.json().catch(() => null);

    if (!body || !body.listingId || typeof body.listingId !== 'string') {
      return NextResponse.json({ error: 'listingId obligatoire manquant' }, { status: 400 });
    }

    const listingId = String(body.listingId);

    // Vérification de l'existence de l'annonce ciblée
    const listing = await db.listing.findUnique({
      where: { id: listingId },
      select: { id: true }
    });

    if (!listing) {
      return NextResponse.json({ error: 'Annonce introuvable' }, { status: 404 });
    }

    const existing = await db.favorite.findUnique({
      where: { userId_listingId: { userId, listingId } }
    });

    if (existing) {
      await db.favorite.delete({ where: { id: existing.id } });
    } else {
      await db.favorite.create({ data: { userId, listingId } });
    }

    const updatedFavorites = await db.favorite.findMany({ where: { userId } });
    return NextResponse.json(updatedFavorites.map(f => f.listingId));
  } catch (error) {
    return NextResponse.json({ error: 'Erreur lors de la modification des favoris' }, { status: 500 });
  }
}
