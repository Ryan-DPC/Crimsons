import { useEffect, useState, useTransition } from 'react'
import { fetchCatalog } from '../api/catalog'
import {
  BRAND_MARK_SRC,
  DownloadIcon,
  PageShell,
  StoreFooter,
  StoreHeader,
} from '../components/StoreChrome'
import {
  DESKTOP_VERSION,
  DIRECT_DOWNLOAD_URL,
  HARDWARE_LABEL,
  HARDWARE_ORDER,
  PRICING_LABEL,
  STATUS_LABEL,
} from '../lib/labels'
import { navigate, pluginPath } from '../lib/routing'
import type { CatalogPlugin, CatalogResponse } from '../types'

const CATALOG_ANCHOR_ID = 'catalogue'

export default function CatalogPage() {
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [category, setCategory] = useState('all')
  const [pending, startTransition] = useTransition()

  useEffect(() => {
    let cancelled = false
    fetchCatalog()
      .then((data) => {
        if (!cancelled) setCatalog(data)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [])

  const plugins: CatalogPlugin[] =
    !catalog
      ? []
      : category === 'all'
        ? catalog.plugins
        : catalog.plugins.filter((p) => p.categories.includes(category))

  const countForCategory = (catId: string) => {
    if (!catalog) return 0
    if (catId === 'all') return catalog.plugins.length
    return catalog.plugins.filter((p) => p.categories.includes(catId)).length
  }

  const categoryLabel = (catId: string) => {
    return catalog?.categories.find((c) => c.id === catId)?.label ?? catId
  }

  const scrollToCatalog = () => {
    document.getElementById(CATALOG_ANCHOR_ID)?.scrollIntoView({ behavior: 'smooth' })
  }

  return (
    <PageShell>
      <StoreHeader />

      <header className="hero">
        <div className="hero-copy">
          <span className="eyebrow">
            <i aria-hidden="true" />
            Catalogue officiel · v{DESKTOP_VERSION}
          </span>
          <h1 className="hero-title">
            Ton setup,
            <br />
            <em>enflammé.</em>
          </h1>
          <p className="hero-subtitle">
            Les extensions Crimsons transforment ton StreamDock en centre de contrôle : jeux,
            musique, lumières, stream. Installe, branche, joue.
          </p>
          <div className="hero-ctas">
            <a
              href={DIRECT_DOWNLOAD_URL}
              className="btn btn-primary"
              title="Télécharger directement l'installateur Crimsons (.exe)"
            >
              <DownloadIcon />
              <span>Télécharger pour Windows</span>
            </a>
            <button type="button" className="btn btn-ghost" onClick={scrollToCatalog}>
              Explorer le catalogue
            </button>
          </div>
          <p className="hero-meta">
            Version {DESKTOP_VERSION} · Windows 10/11 (64-bit) · Installateur officiel
          </p>
        </div>

        <div className="hero-visual" aria-hidden="true">
          <div className="hero-ring hero-ring-outer" />
          <div className="hero-ring" />
          <img className="hero-flame" src={BRAND_MARK_SRC} width={300} height={300} alt="" />
        </div>
      </header>

      <CatalogStats catalog={catalog} />

      {error && <p className="error">{error}</p>}
      {!catalog && !error && <p className="loading-state">Chargement du catalogue…</p>}

      {catalog && (
        <section id={CATALOG_ANCHOR_ID} className="catalog" aria-labelledby="catalog-heading">
          <div className="section-head">
            <h2 id="catalog-heading" className="section-title">
              Extensions & intégrations
            </h2>
            <div className="section-tools">
              {pending && <span className="pending-indicator">Mise à jour…</span>}
              <nav className="filters" aria-label="Catégories">
                <button
                  type="button"
                  aria-pressed={category === 'all'}
                  className={category === 'all' ? 'active' : ''}
                  onClick={() => startTransition(() => setCategory('all'))}
                >
                  <span>Tous</span>
                  <span className="count-pill">{countForCategory('all')}</span>
                </button>
                {catalog.categories.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    title={c.description}
                    aria-pressed={category === c.id}
                    className={category === c.id ? 'active' : ''}
                    onClick={() => startTransition(() => setCategory(c.id))}
                  >
                    <span>{c.label}</span>
                    <span className="count-pill">{countForCategory(c.id)}</span>
                  </button>
                ))}
              </nav>
            </div>
          </div>

          <div className="plugin-grid" aria-live="polite">
            {plugins.length === 0 && (
              <p className="empty-state">Aucun plugin trouvé dans cette catégorie.</p>
            )}
            {plugins.map((plugin, index) => (
              <PluginCard
                key={plugin.id}
                plugin={plugin}
                highlighted={category === 'all' && index === 0}
                categoryLabel={categoryLabel(plugin.categories[1] || plugin.categories[0])}
              />
            ))}
          </div>
        </section>
      )}

      <StoreFooter version={catalog?.version} />
    </PageShell>
  )
}

function CatalogStats({ catalog }: { catalog: CatalogResponse | null }) {
  const all = catalog?.plugins ?? []
  const categories = catalog?.categories.length ?? 0
  const streamdock = all.filter((p) => p.hardware.streamdock).length
  const elgato = all.filter((p) => p.hardware.elgato).length
  const placeholder = '—'

  return (
    <dl className="stats">
      <div>
        <dt>Extensions</dt>
        <dd>{catalog ? all.length : placeholder}</dd>
      </div>
      <div>
        <dt>Catégories</dt>
        <dd>{catalog ? categories : placeholder}</dd>
      </div>
      <div>
        <dt>Compatibles StreamDock / Ajazz</dt>
        <dd>{catalog ? streamdock : placeholder}</dd>
      </div>
      <div>
        <dt>Compatibles Elgato Stream Deck</dt>
        <dd>{catalog ? (elgato > 0 ? elgato : 'Bientôt') : placeholder}</dd>
      </div>
    </dl>
  )
}

function PluginCard({
  plugin,
  highlighted,
  categoryLabel,
}: {
  plugin: CatalogPlugin
  highlighted: boolean
  categoryLabel: string
}) {
  const open = () => navigate(pluginPath(plugin.slug))

  return (
    <article
      className={`plugin-card plugin-card-link${highlighted ? ' plugin-card-highlight' : ''}`}
      role="link"
      tabIndex={0}
      aria-label={`${plugin.name} — voir la fiche`}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          open()
        }
      }}
    >
      <div className="card-header">
        {plugin.icon ? (
          <img
            src={plugin.icon}
            alt=""
            className="plugin-icon"
            width="52"
            height="52"
            loading="lazy"
          />
        ) : (
          <div className="plugin-icon plugin-icon-placeholder">
            {plugin.name.slice(0, 2).toUpperCase()}
          </div>
        )}
        <div className="plugin-titles">
          <h3>{plugin.name}</h3>
          <span className="plugin-category">{categoryLabel}</span>
        </div>
        <span className={`badge-status badge-${plugin.status}`}>{STATUS_LABEL[plugin.status]}</span>
      </div>

      <p className="plugin-description">{plugin.description}</p>

      <div className="card-footer">
        <ul className="hw-pills" aria-label="Compatibilité hardware">
          {HARDWARE_ORDER.map((id) => {
            const ok = plugin.hardware[id]
            return (
              <li
                key={id}
                className={ok ? 'hw-pill hw-pill-ok' : 'hw-pill hw-pill-no'}
                title={ok ? `${HARDWARE_LABEL[id]} : compatible` : `${HARDWARE_LABEL[id]} : pas encore`}
              >
                <span>{HARDWARE_LABEL[id]}</span>
                <span aria-hidden="true">{ok ? '✓' : '—'}</span>
              </li>
            )
          })}
        </ul>
        <span className="card-link">
          <span className="pricing-tag">{PRICING_LABEL[plugin.pricing] ?? plugin.pricing}</span>
          <span className="card-arrow">Voir →</span>
        </span>
      </div>
    </article>
  )
}
