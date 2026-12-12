import BillingResultPage from './pages/BillingResultPage'
import CatalogPage from './pages/CatalogPage'
import PluginPage from './pages/PluginPage'
import { matchBillingPath, matchPluginPath, usePathname, useScrollToTop } from './lib/routing'

export default function App() {
  const pathname = usePathname()
  useScrollToTop(pathname)

  const billingOutcome = matchBillingPath(pathname)
  if (billingOutcome) {
    return <BillingResultPage outcome={billingOutcome} />
  }

  const slug = matchPluginPath(pathname)
  if (slug) {
    return <PluginPage slug={slug} />
  }

  return <CatalogPage />
}
