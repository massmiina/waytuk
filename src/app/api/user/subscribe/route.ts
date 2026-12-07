import { NextResponse } from 'next/server';

/**
 * Ce endpoint direct est désactivé pour des raisons de sécurité.
 * Le statut PRO ne peut être modifié que par un webhook Stripe vérifié (Point 1 de l'audit).
 */
export async function POST() {
  return NextResponse.json(
    { 
      error: "Action non autorisée. L'activation du statut PRO s'effectue exclusivement via le flux de paiement Stripe vérifié." 
    }, 
    { status: 403 }
  );
}

