import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { currentUser } from '@clerk/nextjs/server';

export async function POST(request: Request) {
  try {
    // 1. Authentification stricte via Clerk (aucune confiance accordée au body)
    const clerkUser = await currentUser();
    if (!clerkUser) {
      return NextResponse.json({ error: 'Unauthorized: Session active requise' }, { status: 401 });
    }

    const userId = clerkUser.id;

    // 2. Récupération de l'email primaire vérifié par Clerk
    const primaryEmailObj = clerkUser.emailAddresses.find(
      (e) => e.id === clerkUser.primaryEmailAddressId
    );
    const primaryEmail = primaryEmailObj?.emailAddress?.toLowerCase().trim();

    if (!primaryEmail) {
      return NextResponse.json({ error: 'Adresse email principale introuvable' }, { status: 400 });
    }

    // 3. Extraction des données profil (non critiques) : aucune confiance aux champs id/role/isPro du body
    const body = await request.json().catch(() => ({}));

    const name = clerkUser.fullName || 
                 (clerkUser.firstName ? `${clerkUser.firstName} ${clerkUser.lastName || ''}`.trim() : null) || 
                 (typeof body?.name === 'string' && body.name.trim().length > 0 ? body.name.trim() : null) || 
                 primaryEmail.split('@')[0];

    const avatarUrl = clerkUser.imageUrl || 
                      (typeof body?.avatarUrl === 'string' ? body.avatarUrl : null);

    // 4. Attribution stricte du rôle ADMIN côté serveur :
    // - L'email doit être configuré explicitement dans la variable d'environnement ADMIN_EMAILS
    // - Si la variable est absente ou vide, aucun nouvel admin ne peut être promu
    // - ET l'adresse email doit avoir été vérifiée par Clerk
    const envAdmins = process.env.ADMIN_EMAILS 
      ? process.env.ADMIN_EMAILS.split(',').map(e => e.trim().toLowerCase()).filter(Boolean) 
      : [];
    const isEmailVerified = primaryEmailObj?.verification?.status === 'verified';
    const isEligibleAdmin = isEmailVerified && envAdmins.includes(primaryEmail);

    // 5. Préservation du rôle existant en base (interdiction d'élévation ou de rétrogradation illégitime)
    const existingUser = await db.user.findUnique({
      where: { id: userId },
      select: { role: true }
    });

    let role = 'USER';
    if (existingUser?.role === 'ADMIN' || isEligibleAdmin) {
      role = 'ADMIN';
    }

    // 6. Enregistrement en base : le body.role et body.isPro sont STRICTEMENT ignorés
    const user = await db.user.upsert({
      where: { id: userId },
      update: {
        email: primaryEmail,
        name: name.substring(0, 100),
        avatarUrl,
        role,
        // isPro n'est jamais écrasé ici pour préserver les abonnements actifs
      },
      create: {
        id: userId,
        email: primaryEmail,
        name: name.substring(0, 100),
        avatarUrl,
        role,
        isPro: false,
      }
    });

    console.log(`✅ [Auth Sync] Utilisateur synchronisé : ${user.id} (Rôle: ${user.role})`);
    return NextResponse.json(user);
  } catch (error: any) {
    if (error.code === 'P2002') {
      console.warn(`⚠️ [Auth Sync] Conflit d'unicité (P2002) lors de la synchronisation.`);
      return NextResponse.json({ 
        error: 'Cette adresse email est déjà associée à un autre compte en base de données.',
        code: 'EMAIL_ALREADY_EXISTS'
      }, { status: 409 });
    }
    console.error('❌ [Auth Sync] Erreur critique lors de la synchronisation:', error);
    return NextResponse.json({ 
      error: 'Échec de synchronisation', 
      details: error.message || 'Erreur base de données'
    }, { status: 500 });
  }
}
