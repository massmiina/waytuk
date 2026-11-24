import { NextResponse, NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { z } from 'zod';
import { checkListingModeration } from '@/lib/moderation';
import { auth } from '@clerk/nextjs/server';

export const dynamic = 'force-dynamic';

// Validation Schema for creating a listing
const listingSchema = z.object({
  title: z.string().min(3, "Le titre doit faire au moins 3 caractères"),
  description: z.string().min(10, "La description doit faire au moins 10 caractères"),
  price: z.number().positive("Le prix doit être positif"),
  category: z.string().min(1, "La catégorie est obligatoire"),
  location: z.string().min(1, "La localisation est obligatoire"),
  sellerId: z.string().optional(), // Ignoré côté serveur au profit de la session Clerk
  images: z.array(z.string()).default([]),
  details: z.object({}).passthrough().optional(),
});

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    
    // Extraction des filtres
    const q = searchParams.get('q');
    const category = searchParams.get('category');
    const minPrice = searchParams.get('minPrice');
    const maxPrice = searchParams.get('maxPrice');
    const location = searchParams.get('location');
    // Sécurité stricte du statut :
    // Pour le public et les utilisateurs normaux, le statut est STRICTEMENT forcé à 'ACTIVE'.
    // Seul un administrateur connecté est autorisé à interroger un statut différent (ex: PENDING_REVIEW, ALL).
    let targetStatus: string | undefined = 'ACTIVE';
    const requestedStatus = searchParams.get('status');

    if (requestedStatus && requestedStatus !== 'ACTIVE') {
      const { userId: authUserId } = await auth();
      const isAdmin = authUserId 
        ? (await db.user.findUnique({ where: { id: authUserId }, select: { role: true } }))?.role === 'ADMIN' 
        : false;

      if (isAdmin) {
        targetStatus = requestedStatus === 'ALL' ? undefined : requestedStatus;
      } else {
        targetStatus = 'ACTIVE';
      }
    }

    const limit = parseInt(searchParams.get('limit') || '12');
    const page = parseInt(searchParams.get('page') || '1');
    const skip = (page - 1) * limit;

    // Construction de la requête Prisma
    const where: any = {
      ...(targetStatus ? { status: targetStatus } : {}),
    };

    if (q) {
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } }
      ];
    }

    if (category && category !== 'Toutes') {
      where.category = category;
    }

    if (location) {
      where.location = { contains: location, mode: 'insensitive' };
    }

    if (minPrice || maxPrice) {
      where.price = {};
      if (minPrice) where.price.gte = parseFloat(minPrice);
      if (maxPrice) where.price.lte = parseFloat(maxPrice);
    }

    // Exécution de la requête avec pagination et comptage
    const [records, total] = await Promise.all([
      db.listing.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          seller: {
            select: {
              id: true,
              name: true,
              isPro: true,
              avatarUrl: true
            } as any
          }
        }
      }),
      db.listing.count({ where })
    ]);
    
    const listings = records.map(l => {
      let images = [];
      let details = {};
      try { images = JSON.parse(l.images); } catch(e) { console.error('JSON Parse Error (Images):', l.id); }
      try { details = l.details ? JSON.parse(l.details) : {}; } catch(e) { console.error('JSON Parse Error (Details):', l.id); }
      return { 
        ...l, 
        images, 
        details,
        createdAt: l.createdAt.toISOString() 
      };
    });

    return NextResponse.json({
      listings,
      metadata: {
        total,
        page,
        limit,
        hasMore: total > skip + listings.length
      }
    });
  } catch (error: any) {
    console.error('Listings GET Error:', error);
    return NextResponse.json({ error: 'Failed to fetch listings' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    // 1. Authentification obligatoire via Clerk (aucun utilisateur anonyme ne peut publier)
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized: Connexion requise' }, { status: 401 });
    }

    const rawData = await request.json().catch(() => null);
    if (!rawData) {
      return NextResponse.json({ error: 'Corps de requête invalide' }, { status: 400 });
    }

    // 2. Validation Zod des données
    const validated = listingSchema.safeParse(rawData);
    
    if (!validated.success) {
      console.warn('Validation failed:', validated.error.format());
      return NextResponse.json({ 
        error: 'Données invalides. Veuillez vérifier tous les champs.', 
        details: validated.error.flatten().fieldErrors 
      }, { status: 400 });
    }

    const { data } = validated;

    // 3. L'auteur de l'annonce est OBLIGATOIREMENT l'utilisateur authentifié (sellerId du body écrasé)
    const sellerId = userId;

    // 4. Vérification d'existence et contrôle anti-bannissement
    const user = await db.user.findUnique({ where: { id: sellerId } });
    
    if (!user) {
      console.warn(`Listing creation attempt for non-existent user: ${sellerId}`);
      return NextResponse.json({ error: 'Utilisateur introuvable.' }, { status: 404 });
    }

    if (user.isBanned) {
      console.warn(`Banned user attempt: ${sellerId}`);
      return NextResponse.json({ error: 'Votre compte a été suspendu par un administrateur.' }, { status: 403 });
    }

    // 5. Contrôle des quotas de photos selon le statut PRO (3 photos gratuit, 10 photos PRO)
    const photoLimit = user.isPro ? 10 : 3;
    if (data.images.length > photoLimit) {
      console.warn(`Photo limit exceeded: ${data.images.length} > ${photoLimit}`);
      return NextResponse.json({ 
        error: `Limite de photos dépassée. Les membres ${user.isPro ? 'Pro' : 'Classiques'} sont limités à ${photoLimit} photos.` 
      }, { status: 403 });
    }

    // 6. Scan de modération automatisé
    const moderation = checkListingModeration(data.title, data.description, data.price);
    const initialStatus = moderation.isSuspicious ? 'PENDING_REVIEW' : 'ACTIVE';
    
    const finalDetails = {
      ...(data.details || {}),
      ...(moderation.isSuspicious ? { moderationReasons: moderation.reasons } : {})
    };

    // 7. Enregistrement en base de données
    const created = await db.listing.create({
      data: {
        title: data.title,
        description: data.description,
        price: data.price,
        category: data.category,
        location: data.location,
        images: JSON.stringify(data.images),
        details: JSON.stringify(finalDetails),
        sellerId: sellerId,
        status: initialStatus
      } as any
    });

    console.log(`✅ [Listings POST] Annonce créée : ${created.id} par l'utilisateur : ${sellerId} (Statut: ${created.status})`);

    return NextResponse.json({
      ...created,
      images: JSON.parse(created.images),
      details: JSON.parse(created.details || '{}'),
      createdAt: created.createdAt.toISOString()
    }, { status: 201 });
  } catch (error: any) {
    console.error('Listings POST Error:', error);
    return NextResponse.json({ 
      error: 'Erreur interne du serveur lors de la publication.',
      details: error.message 
    }, { status: 500 });
  }
}
