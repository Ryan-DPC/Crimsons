import { StoreFooter, StoreHeader, PageShell } from '../components/StoreChrome'
import { navigate } from '../lib/routing'

export type BillingOutcome = 'success' | 'cancel'

const COPY: Record<BillingOutcome, { title: string; body: string }> = {
  success: {
    title: 'Paiement confirmé',
    body: 'Merci ! Ton abonnement est en cours d’activation. Reviens dans CRIMSONS : le Premium apparaît en général en moins d’une minute.',
  },
  cancel: {
    title: 'Paiement annulé',
    body: 'Aucun montant n’a été débité. Tu peux relancer l’abonnement depuis CRIMSONS quand tu veux.',
  },
}

/** Landing page Stripe Checkout redirects to. Entitlement is granted by the webhook, never by this page. */
export default function BillingResultPage({ outcome }: { outcome: BillingOutcome }) {
  const copy = COPY[outcome]
  return (
    <PageShell>
      <StoreHeader compact />
      <div className="detail-missing">
        <h1 className="detail-title">{copy.title}</h1>
        <p className="detail-summary">{copy.body}</p>
        <button type="button" className="download-btn" onClick={() => navigate('/')}>
          Retour au store
        </button>
      </div>
      <StoreFooter />
    </PageShell>
  )
}
