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

    if (!data || !data.content || typeof data.content !== 'string' || data.content.trim().length === 0) {
      return NextResponse.json({ error: 'Le contenu du message est obligatoire' }, { status: 400 });
    }

    const senderId = userId;

    // 2. Vérification du statut de l'expéditeur (anti-bannissement)
    const sender = await db.user.findUnique({ where: { id: senderId }, select: { isBanned: true } });
    if (sender?.isBanned) {
      return NextResponse.json({ error: 'Votre compte a été suspendu par un administrateur.' }, { status: 403 });
    }

    let conversation: { id: string; listingId: string; buyerId: string; sellerId: string } | null = null;
    let targetListingId: string;
    let buyerId: string;
    let sellerId: string;
    let receiverId: string;

    if (data.conversationId) {
      // Cas A : conversationId fourni -> Contrôle strict des participants
      conversation = await db.conversation.findUnique({
        where: { id: String(data.conversationId) },
        select: { id: true, listingId: true, buyerId: true, sellerId: true }
      });

      if (!conversation) {
        return NextResponse.json({ error: 'Conversation introuvable' }, { status: 404 });
      }

      // Vérifier que l'utilisateur en est participant (403 sinon)
      if (senderId !== conversation.buyerId && senderId !== conversation.sellerId) {
        return NextResponse.json({ error: 'Forbidden: Vous ne participez pas à cette conversation' }, { status: 403 });
      }

      // Déduire le destinataire (l'autre participant) et ignorer le receiverId du body
      receiverId = senderId === conversation.buyerId ? conversation.sellerId : conversation.buyerId;
      targetListingId = conversation.listingId;
      buyerId = conversation.buyerId;
      sellerId = conversation.sellerId;
    } else {
      // Cas B : Nouvelle conversation -> Déclenchée obligatoirement par un acheteur sur une annonce
      if (!data.listingId) {
        return NextResponse.json({ error: 'listingId obligatoire si conversationId n\'est pas fourni' }, { status: 400 });
      }

      const listing = await db.listing.findUnique({
        where: { id: String(data.listingId) },
        select: { id: true, sellerId: true }
      });

      if (!listing) {
        return NextResponse.json({ error: 'Annonce introuvable' }, { status: 404 });
      }

      sellerId = listing.sellerId;

      // Le vendeur ne peut pas initier une conversation à l'envers sur sa propre annonce
      if (senderId === sellerId) {
        return NextResponse.json({ error: 'Le vendeur ne peut pas initier une conversation sur sa propre annonce' }, { status: 400 });
      }

      // L'acheteur est impérativement l'utilisateur authentifié
      buyerId = senderId;

      // Si un receiverId est fourni dans le body pour une nouvelle conversation, il doit correspondre au vendeur
      if (data.receiverId && String(data.receiverId) !== sellerId) {
        return NextResponse.json({ error: 'Le destinataire doit être le vendeur de cette annonce' }, { status: 400 });
      }

      receiverId = sellerId;
      targetListingId = listing.id;
    }

    if (senderId === receiverId) {
      return NextResponse.json({ error: 'Impossible de s\'envoyer un message à soi-même' }, { status: 400 });
    }

    // 3. Transaction atomique : création/récupération de la conversation + insertion du message
    let createdMessage;
    let attempts = 0;
    while (attempts < 2) {
      attempts++;
      try {
        createdMessage = await db.$transaction(async (tx) => {
          let convId = conversation?.id;

          if (!convId) {
            const upsertedConv = await tx.conversation.upsert({
              where: {
                listingId_buyerId_sellerId: {
                  listingId: targetListingId,
                  buyerId,
                  sellerId,
                }
              },
              update: {
                updatedAt: new Date(),
              },
              create: {
                listingId: targetListingId,
                buyerId,
                sellerId,
              }
            });
            convId = upsertedConv.id;
          } else {
            await tx.conversation.update({
              where: { id: convId },
              data: { updatedAt: new Date() }
            });
          }

          const message = await tx.message.create({
            data: {
              content: data.content.trim(),
              conversationId: convId,
              senderId,
              receiverId,
              listingId: targetListingId,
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
