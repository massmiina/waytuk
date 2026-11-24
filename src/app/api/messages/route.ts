import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { auth } from '@clerk/nextjs/server';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized: Connexion requise' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const conversationId = searchParams.get('conversationId');

    if (conversationId) {
      // Vérifier que la conversation existe ET que l'utilisateur connecté en est participant
      const conversation = await db.conversation.findUnique({
        where: { id: conversationId },
        select: { buyerId: true, sellerId: true }
      });

      if (!conversation) {
        return NextResponse.json({ error: 'Conversation introuvable' }, { status: 404 });
      }

      if (conversation.buyerId !== userId && conversation.sellerId !== userId) {
        return NextResponse.json({ error: 'Forbidden: Vous ne participez pas à cette conversation' }, { status: 403 });
      }

      const messages = await db.message.findMany({
        where: { conversationId },
        orderBy: { createdAt: 'asc' },
        include: {
          sender: { select: { name: true, avatarUrl: true } }
        }
      });
      return NextResponse.json(messages);
    }

    // Récupérer uniquement les messages où l'utilisateur connecté est expéditeur ou destinataire
    const messages = await db.message.findMany({
      where: {
        OR: [
          { senderId: userId },
          { receiverId: userId }
        ]
      },
      orderBy: { createdAt: 'desc' },
      take: 50
    });
    return NextResponse.json(messages);
  } catch (error: any) {
    console.error('Messages GET Error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    // 1. Authentification obligatoire via Clerk
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized: Connexion requise' }, { status: 401 });
    }

    const data = await request.json().catch(() => null);

    if (!data || !data.listingId || !data.receiverId || !data.content || typeof data.content !== 'string' || data.content.trim().length === 0) {
      return NextResponse.json({ error: 'Champs obligatoires manquants ou invalides' }, { status: 400 });
    }

    // 2. L'expéditeur est IMPÉRATIVEMENT l'utilisateur authentifié (le senderId du body est ignoré)
    const senderId = userId;
    const receiverId = String(data.receiverId);

    if (senderId === receiverId) {
      return NextResponse.json({ error: 'Impossible de s\'envoyer un message à soi-même' }, { status: 400 });
    }

    // 2bis. Vérification du statut de l'expéditeur (anti-bannissement)
    const sender = await db.user.findUnique({ where: { id: senderId }, select: { isBanned: true } });
    if (sender?.isBanned) {
      return NextResponse.json({ error: 'Votre compte a été suspendu par un administrateur.' }, { status: 403 });
    }

    // 3. Vérification de l'annonce
    const listing = await db.listing.findUnique({
      where: { id: String(data.listingId) },
      select: { id: true, sellerId: true }
    });

    if (!listing) {
      return NextResponse.json({ error: 'Annonce introuvable' }, { status: 404 });
    }

    // 4. Détermination des rôles acheteur/vendeur
    const sellerId = listing.sellerId;
    let buyerId: string;

    if (senderId === sellerId) {
      // Le vendeur répond à un acheteur
      buyerId = receiverId;
    } else {
      // L'acheteur contacte le vendeur
      buyerId = senderId;
      // Le destinataire doit impérativement être le propriétaire de l'annonce
      if (receiverId !== sellerId) {
        return NextResponse.json({ error: 'Le destinataire doit être le vendeur de cette annonce' }, { status: 400 });
      }
    }

    // 5. Contrôle strict de participation : l'utilisateur authentifié DOIT être l'acheteur ou le vendeur
    if (senderId !== buyerId && senderId !== sellerId) {
      return NextResponse.json({ error: 'Forbidden: Vous n\'êtes ni acheteur ni vendeur sur cette annonce' }, { status: 403 });
    }

    // 6. Transaction atomique : création/récupération de la conversation + insertion du message
    // Prisma upsert génère un "INSERT INTO ... ON CONFLICT DO UPDATE" natif Postgres.
    // Si une course concurrente exceptionnelle avorte la transaction Postgres, la boucle réessaie
    // la transaction ENTIÈRE avec un nouveau bloc BEGIN/COMMIT propre.
    let createdMessage;
    let attempts = 0;
    while (attempts < 2) {
      attempts++;
      try {
        createdMessage = await db.$transaction(async (tx) => {
          const conversation = await tx.conversation.upsert({
            where: {
              listingId_buyerId_sellerId: {
                listingId: listing.id,
                buyerId,
                sellerId,
              }
            },
            update: {
              updatedAt: new Date(),
            },
            create: {
              listingId: listing.id,
              buyerId,
              sellerId,
            }
          });

          const message = await tx.message.create({
            data: {
              content: data.content.trim(),
              conversationId: conversation.id,
              senderId,
              receiverId,
              listingId: listing.id,
              status: 'UNREAD'
            }
          });

          return message;
        });
        break;
      } catch (err: any) {
        if (err.code === 'P2002' && attempts < 2) {
          console.warn(`⚠️ [Messages POST] Conflit P2002 détecté, nouvelle tentative de la transaction entière...`);
          continue;
        }
        throw err;
      }
    }

    return NextResponse.json(createdMessage, { status: 201 });
  } catch (error: any) {
    console.error('Message POST Error:', error);
    return NextResponse.json({ error: 'Erreur lors de l\'envoi du message', details: error.message }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized: Connexion requise' }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    if (!body || !body.conversationId) {
      return NextResponse.json({ error: 'conversationId requis' }, { status: 400 });
    }

    // Marque comme lus UNIQUEMENT les messages destinés à l'utilisateur authentifié
    await db.message.updateMany({
      where: { 
        conversationId: String(body.conversationId), 
        receiverId: userId,
        status: 'UNREAD' 
      },
      data: { status: 'READ' }
    });
    
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: 'Erreur lors de la mise à jour des messages' }, { status: 500 });
  }
}
