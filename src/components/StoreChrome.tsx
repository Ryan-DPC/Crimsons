import type { ReactNode } from 'react'
import { navigate } from '../lib/routing'
import { DESKTOP_VERSION, DIRECT_DOWNLOAD_URL } from '../lib/labels'

/** HoopsLive support inbox — domain matches store.hoopslive.ch (not hoppslive). */
export const SUPPORT_EMAIL = 'noreply@hoopslive.ch'

export const BRAND_MARK_SRC = '/brand/crimsons-mark.svg'

export function WindowsIcon({ size = 18 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path d="M0 3.449L9.75 2.1v9.451H0m10.949-9.602L24 0v11.4H10.949M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-12.949-1.801" />
    </svg>
  )
}

export function DownloadIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 20 20"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10 3v10m0 0l-4-4m4 4l4-4M3 17h14" />
    </svg>
  )
}

export function StoreHeader({ compact = false }: { compact?: boolean }) {
  return (
    <nav className={`topbar${compact ? ' topbar-compact' : ''}`} aria-label="Navigation principale">
      <button type="button" className="brand-link" onClick={() => navigate('/')}>
        <img className="brand-mark" src={BRAND_MARK_SRC} width={30} height={30} alt="" aria-hidden="true" />
        <span className="brand">CRIMSONS</span>
        <span className="brand-tag">STORE</span>
      </button>

      <div className="topbar-links">
        <button type="button" className="topbar-link topbar-link-active" onClick={() => navigate('/')}>
          Catalogue
        </button>
        <a className="topbar-link" href={`mailto:${SUPPORT_EMAIL}`}>
          Support
        </a>
      </div>

      <a
        href={DIRECT_DOWNLOAD_URL}
        className="btn btn-ghost topbar-cta"
        title={`Télécharger Crimsons ${DESKTOP_VERSION} pour Windows (.exe)`}
      >
        <WindowsIcon />
        <span>Télécharger</span>
      </a>
    </nav>
  )
}

export function StoreFooter({ version }: { version?: number }) {
  return (
    <footer className="footer">
      <div className="footer-content">
        <div className="footer-brand">
          <img src={BRAND_MARK_SRC} width={18} height={18} alt="" aria-hidden="true" />
          <span>
            <strong>Crimsons Store</strong> · Conçu par Chin0Studio
          </span>
        </div>
        <div className="footer-links">
          <a href={DIRECT_DOWNLOAD_URL} className="footer-link">
            Télécharger Crimsons
          </a>
          <span className="footer-sep">·</span>
          <a
            href={`mailto:${SUPPORT_EMAIL}`}
            className="footer-link"
            aria-label={`Contact support — ${SUPPORT_EMAIL}`}
          >
            Contact support
          </a>
          <span className="footer-sep">·</span>
          <span className="footer-meta">v{version ?? 2}</span>
        </div>
      </div>
    </footer>
  )
}

export function PageShell({ children }: { children: ReactNode }) {
  return (
    <>
      <div className="backdrop" aria-hidden="true">
        <div className="backdrop-glow" />
        <div className="backdrop-grid" />
      </div>
      <div className="page">{children}</div>
    </>
  )
}
