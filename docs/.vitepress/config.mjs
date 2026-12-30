import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitepress'
import { createRequire } from 'node:module'
import { isNoindex, SUMMARY } from './seo.mjs'

const configDir = path.dirname(fileURLToPath(import.meta.url))
const docsDir = path.resolve(configDir, '..')
// Canonical URLs, hreflang, Open Graph and structured data always name the primary domain, also
// in the GitHub Pages copy (served under /kuadashboard/): one canonical site, not two competing.
const siteUrl = (process.env.SITE_URL || 'https://kuadashboard.navarrocarter.com').replace(/\/+$/, '')
const base = process.env.VITEPRESS_BASE || (process.env.SITE_URL ? '/' : '/kuadashboard/')

// "## Unreleased" of the changelog pages is filled from the fragments in changes/ when the page
// renders (scripts/changelog.js): pull requests add a file instead of editing the same lines.
function unreleasedChangelog() {
  const changelog = createRequire(import.meta.url)('../../scripts/changelog.js')
  return {
    name: 'kua-unreleased-changelog',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?')[0].replace(/\\/g, '/')
      if (!/\/docs\/(es\/)?changelog\.md$/.test(file)) return null
      return changelog.withUnreleased(code, changelog.readFragments(), file.endsWith('/es/changelog.md') ? 'es' : 'en')
    },
  }
}

function pageRoute(page) {
  const normalized = page.replace(/\\/g, '/')
  if (normalized === 'index.md') return '/'
  const route = normalized.replace(/\.md$/, '')
  if (route.endsWith('/index')) return `/${route.slice(0, -'/index'.length)}/`
  return `/${route}.html`
}

function absoluteUrl(route) {
  return `${siteUrl}${route === '/' ? '/' : route}`
}

function translatedPage(page) {
  return page.startsWith('es/') ? page.slice(3) : `es/${page}`
}

function hasPage(page) {
  return fs.existsSync(path.join(docsDir, page))
}

const APP_VERSION = JSON.parse(fs.readFileSync(path.resolve(docsDir, '..', 'package.json'), 'utf8')).version

const SECTION_NAMES = {
  en: { features: 'Features', guide: 'Guide', manual: 'Manual', architecture: 'Architecture' },
  es: { features: 'Funcionalidades', guide: 'Guía', manual: 'Manual', architecture: 'Arquitectura' },
}

// Home → section → page, for the breadcrumb of search results.
function breadcrumbSchema(page, title, language) {
  const prefix = language === 'es' ? 'es/' : ''
  const relative = page.slice(prefix.length)
  const items = [{ name: 'KUA', url: absoluteUrl(pageRoute(`${prefix}index.md`)) }]
  const section = relative.includes('/') ? relative.split('/')[0] : null
  if (section && SECTION_NAMES[language][section] && relative !== `${section}/index.md` && hasPage(`${prefix}${section}/index.md`)) {
    items.push({ name: SECTION_NAMES[language][section], url: absoluteUrl(pageRoute(`${prefix}${section}/index.md`)) })
  }
  items.push({ name: String(title || '').replace(/ \| KUA$/, ''), url: absoluteUrl(pageRoute(page)) })
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({ '@type': 'ListItem', position: index + 1, name: item.name, item: item.url })),
  }
}

const faqSchema = (faq, language) => ({
  '@type': 'FAQPage',
  inLanguage: language,
  mainEntity: faq.map(item => ({ '@type': 'Question', name: item.q, acceptedAnswer: { '@type': 'Answer', text: item.a } })),
})

// Structured data of a page: the site and the app on the home pages and on the landing pages
// (frontmatter `schema: app`), the FAQ of any page that has one (the same questions the page
// shows), and a breadcrumb everywhere but the home.
function pageSchema({ page, url, title, language, frontmatter = {} }) {
  const home = page === 'index.md' || page === 'es/index.md'
  const faq = Array.isArray(frontmatter.faq) ? frontmatter.faq : []
  const graph = [
    ...(home ? [websiteSchema(url, language)] : []),
    ...(home || frontmatter.schema === 'app' ? [appSchema(url, language, home ? null : frontmatter.description)] : []),
    ...(faq.length ? [faqSchema(faq, language)] : []),
    ...(home ? [] : [breadcrumbSchema(page, title, language)]),
  ]
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph })
}

const AUTHOR = { '@type': 'Person', name: 'Luis Ignacio Navarro Carter', url: 'https://github.com/lnavarrocarter' }

function websiteSchema(url, language) {
  return {
    '@type': 'WebSite',
    name: 'KUA — Know Unified Administration',
    alternateName: ['KuaDashboard', 'KUA Dashboard'],
    url,
    inLanguage: language,
    publisher: AUTHOR,
  }
}

function appSchema(url, language, description) {
  return {
    '@type': 'SoftwareApplication',
    name: 'KUA',
    alternateName: 'KuaDashboard',
    applicationCategory: 'DeveloperApplication',
    applicationSubCategory: 'Kubernetes and cloud management',
    operatingSystem: 'Windows, macOS, Linux',
    softwareVersion: APP_VERSION,
    description: description || SUMMARY[language] || SUMMARY.en,
    url,
    image: absoluteUrl('/og-image.png'),
    screenshot: absoluteUrl('/screenshots/dashboard-main.png'),
    downloadUrl: 'https://github.com/lnavarrocarter/kuadashboard/releases',
    installUrl: absoluteUrl(language === 'es' ? '/es/download.html' : '/download.html'),
    license: 'https://opensource.org/licenses/MIT',
    isAccessibleForFree: true,
    author: AUTHOR,
    sameAs: ['https://github.com/lnavarrocarter/kuadashboard'],
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  }
}

// Order: understand, compare, download, learn. Legal, architecture and sponsor
// live in the footer; their URLs do not change.
const enNav = [
  { text: 'Product', link: '/' },
  { text: 'Features', link: '/features/' },
  { text: 'Pricing', link: '/pricing' },
  { text: 'Download', link: '/download' },
  { text: 'Guide', link: '/guide/getting-started' },
  { text: 'Changelog', link: '/changelog' },
  { text: 'GitHub ★', link: 'https://github.com/lnavarrocarter/kuadashboard' },
  { text: 'My account', link: 'https://app.kuadashboard.navarrocarter.com/' },
]

const esNav = [
  { text: 'Producto', link: '/es/' },
  { text: 'Funcionalidades', link: '/es/features/' },
  { text: 'Precios', link: '/es/pricing' },
  { text: 'Descargar', link: '/es/download' },
  { text: 'Guía', link: '/es/guide/getting-started' },
  { text: 'Changelog', link: '/es/changelog' },
  { text: 'GitHub ★', link: 'https://github.com/lnavarrocarter/kuadashboard' },
  { text: 'Mi cuenta', link: 'https://app.kuadashboard.navarrocarter.com/' },
]

const enProduct = { text: 'Product', items: [
  { text: 'Overview', link: '/' },
  { text: 'Features', link: '/features/' },
  { text: 'Pricing', link: '/pricing' },
  { text: 'Download', link: '/download' },
]}

const esProduct = { text: 'Producto', items: [
  { text: 'Resumen', link: '/es/' },
  { text: 'Funcionalidades', link: '/es/features/' },
  { text: 'Precios', link: '/es/pricing' },
  { text: 'Descargar', link: '/es/download' },
]}

// Landing pages for what people search for (#322).
const USE_CASES = ['kubernetes-dashboard', 'multi-cloud-dashboard', 'aws-dashboard', 'google-cloud-console-alternative', 'vercel-dashboard', 'lens-alternative']

const enUseCases = { text: 'Use cases', items: [
  { text: 'Kubernetes dashboard', link: '/kubernetes-dashboard' },
  { text: 'Multi-cloud dashboard', link: '/multi-cloud-dashboard' },
  { text: 'AWS dashboard', link: '/aws-dashboard' },
  { text: 'Google Cloud console alternative', link: '/google-cloud-console-alternative' },
  { text: 'Vercel dashboard', link: '/vercel-dashboard' },
  { text: 'Lens and k9s alternative', link: '/lens-alternative' },
]}

const esUseCases = { text: 'Casos de uso', items: [
  { text: 'Dashboard de Kubernetes', link: '/es/kubernetes-dashboard' },
  { text: 'Dashboard multi-cloud', link: '/es/multi-cloud-dashboard' },
  { text: 'Dashboard de AWS', link: '/es/aws-dashboard' },
  { text: 'Alternativa a la consola de Google Cloud', link: '/es/google-cloud-console-alternative' },
  { text: 'Dashboard de Vercel', link: '/es/vercel-dashboard' },
  { text: 'Alternativa a Lens y k9s', link: '/es/lens-alternative' },
]}

const enReference = { text: 'Technical reference', items: [
  { text: 'Architecture', link: '/architecture/' },
]}

const esReference = { text: 'Referencia técnica', items: [
  { text: 'Arquitectura', link: '/es/architecture/' },
]}

const enGuide = { text: 'Guide', items: [
  { text: 'Getting Started', link: '/guide/getting-started' },
  { text: 'Installation', link: '/guide/installation' },
  { text: 'Credential setup', link: '/guide/credentials' },
  { text: 'Configuration', link: '/guide/configuration' },
  { text: 'Electron Desktop App', link: '/guide/electron' },
  { text: 'Code Signing & Trust', link: '/guide/code-signing' },
  { text: 'Certification ZoZE/001347/US', link: '/guide/certificate-order-zoze-001347-us' },
]}

const esGuide = { text: 'Guía', items: [
  { text: 'Primeros Pasos', link: '/es/guide/getting-started' },
  { text: 'Instalación', link: '/es/guide/installation' },
  { text: 'Configurar credenciales', link: '/es/guide/credentials' },
  { text: 'Configuración', link: '/es/guide/configuration' },
  { text: 'App Electron', link: '/es/guide/electron' },
  { text: 'Firma y Confianza', link: '/es/guide/code-signing' },
  { text: 'Certificacion ZoZE/001347/US', link: '/es/guide/certificate-order-zoze-001347-us' },
]}

const enFeatures = { text: 'Features', items: [
  { text: 'Overview', link: '/features/' },
  { text: 'Kubernetes', link: '/features/kubernetes' },
  { text: 'AWS Integration', link: '/features/aws' },
  { text: 'AWS AI (SageMaker)', link: '/features/aws-ai' },
  { text: 'GCP Integration', link: '/features/gcp' },
  { text: 'Vercel Integration', link: '/features/vercel' },
  { text: 'Proxmox VE', link: '/features/proxmox' },
  { text: 'Docker Hosts', link: '/features/docker' },
  { text: 'Databases', link: '/features/databases' },
  { text: 'Host Agent & Traces', link: '/features/host-agent' },
  { text: 'Port Forwarding', link: '/features/port-forwarding' },
  { text: 'Terminal & Shell', link: '/features/terminal' },
  { text: 'Advisor', link: '/features/advisor' },
  { text: 'AI Agents', link: '/features/ai-agents' },
  { text: 'VS Code', link: '/features/vscode' },
]}

const esFeatures = { text: 'Funcionalidades', items: [
  { text: 'Resumen', link: '/es/features/' },
  { text: 'Kubernetes', link: '/es/features/kubernetes' },
  { text: 'Integración AWS', link: '/es/features/aws' },
  { text: 'IA en AWS (SageMaker)', link: '/es/features/aws-ai' },
  { text: 'Integración GCP', link: '/es/features/gcp' },
  { text: 'Integración Vercel', link: '/es/features/vercel' },
  { text: 'Proxmox VE', link: '/es/features/proxmox' },
  { text: 'Hosts Docker', link: '/es/features/docker' },
  { text: 'Databases', link: '/es/features/databases' },
  { text: 'Agente de host y trazas', link: '/es/features/host-agent' },
  { text: 'Port Forwarding', link: '/es/features/port-forwarding' },
  { text: 'Terminal & Shell', link: '/es/features/terminal' },
  { text: 'Advisor', link: '/es/features/advisor' },
  { text: 'Agentes IA', link: '/es/features/ai-agents' },
  { text: 'VS Code', link: '/es/features/vscode' },
]}

const enArchitecture = { text: 'Architecture', items: [
  { text: 'Overview', link: '/architecture/' },
  { text: 'Control Plane Documentation Boundary', link: '/architecture/control-plane-boundary' },
  { text: 'KUA Application Contract', link: '/architecture/kuapps-application-contract' },
  { text: 'KUApps Action Catalog', link: '/architecture/kuapps-action-catalog' },
  { text: 'Workspace Phase 3', link: '/architecture/workspace-phase-3' },
  { text: 'Workspace Phase 4', link: '/architecture/workspace-phase-4' },
  { text: 'Accelerator Detection', link: '/architecture/accelerators' },
  { text: 'Backend API', link: '/architecture/backend' },
  { text: 'Frontend (Vue 3)', link: '/architecture/frontend' },
  { text: 'Electron', link: '/architecture/electron' },
]}

const esArchitecture = { text: 'Arquitectura', items: [
  { text: 'Resumen', link: '/es/architecture/' },
  { text: 'Límite documental del Control Plane', link: '/es/architecture/control-plane-boundary' },
  { text: 'Contrato de KUA Application', link: '/es/architecture/kuapps-application-contract' },
  { text: 'Catálogo de acciones de KUApps', link: '/es/architecture/kuapps-action-catalog' },
  { text: 'Workspace Fase 3', link: '/es/architecture/workspace-phase-3' },
  { text: 'Workspace Fase 4', link: '/es/architecture/workspace-phase-4' },
  { text: 'Detección de aceleradores', link: '/es/architecture/accelerators' },
  { text: 'Backend API', link: '/es/architecture/backend' },
  { text: 'Frontend (Vue 3)', link: '/es/architecture/frontend' },
  { text: 'Electron', link: '/es/architecture/electron' },
]}

// Product → Guide → Technical reference, with the current section expanded.
const enSidebar = {
  '/guide/': [enProduct, enGuide, enReference],
  '/features/': [enProduct, enFeatures, enUseCases, enReference],
  '/download': [enProduct, enGuide, enReference],
  '/pricing': [enProduct, enGuide, enReference],
  ...Object.fromEntries(USE_CASES.map(page => [`/${page}`, [enProduct, enUseCases, enFeatures]])),
  '/architecture/': [enProduct, enGuide, enArchitecture],
}

const esSidebar = {
  '/es/guide/': [esProduct, esGuide, esReference],
  '/es/features/': [esProduct, esFeatures, esUseCases, esReference],
  '/es/download': [esProduct, esGuide, esReference],
  '/es/pricing': [esProduct, esGuide, esReference],
  ...Object.fromEntries(USE_CASES.map(page => [`/es/${page}`, [esProduct, esUseCases, esFeatures]])),
  '/es/architecture/': [esProduct, esGuide, esArchitecture],
}

const enFooter = {
  message: `Released under the MIT License. <a href="${base}terms">Terms</a> · <a href="${base}privacy_policy">Privacy</a> · <a href="${base}EULA">EULA</a> · <a href="${base}architecture/">Architecture</a> · <a href="${base}sponsor">Sponsor</a><br><a href="${base}kubernetes-dashboard">Kubernetes dashboard</a> · <a href="${base}multi-cloud-dashboard">Multi-cloud dashboard</a> · <a href="${base}aws-dashboard">AWS dashboard</a> · <a href="${base}google-cloud-console-alternative">Google Cloud console alternative</a> · <a href="${base}vercel-dashboard">Vercel dashboard</a> · <a href="${base}lens-alternative">Lens alternative</a><br> <a href="mailto:support@kuadashboard.navarrocarter.com">support@kuadashboard.navarrocarter.com</a>`,
  copyright: 'Copyright © 2024-present KuaDashboard',
}

const esFooter = {
  message: `Publicado bajo la licencia MIT. <a href="${base}es/terms">Términos</a> · <a href="${base}es/privacy_policy">Privacidad</a> · <a href="${base}es/EULA">EULA</a> · <a href="${base}es/architecture/">Arquitectura</a> · <a href="${base}es/sponsor">Patrocinar</a><br><a href="${base}es/kubernetes-dashboard">Dashboard de Kubernetes</a> · <a href="${base}es/multi-cloud-dashboard">Dashboard multi-cloud</a> · <a href="${base}es/aws-dashboard">Dashboard de AWS</a> · <a href="${base}es/google-cloud-console-alternative">Alternativa a la consola de Google Cloud</a> · <a href="${base}es/vercel-dashboard">Dashboard de Vercel</a> · <a href="${base}es/lens-alternative">Alternativa a Lens</a><br> <a href="mailto:support@kuadashboard.navarrocarter.com">support@kuadashboard.navarrocarter.com</a>`,
  copyright: 'Copyright © 2024-present KuaDashboard',
}
export default defineConfig({
  title: 'KUA — Kubernetes & Multi-Cloud Dashboard',
  titleTemplate: ':title | KUA',
  description: 'KUA is an open source Kubernetes and multi-cloud dashboard for AWS, GCP, Vercel, Helm, logs and infrastructure operations.',
  base,
  ignoreDeadLinks: true,
  vite: { plugins: [unreleasedChangelog()] },

  head: [
    ['meta', { name: 'author', content: 'KuaDashboard' }],
    ['meta', { name: 'theme-color', content: '#0f172a' }],
    ['meta', { property: 'og:site_name', content: 'KUA — Know Unified Administration' }],
    ['meta', { property: 'og:type', content: 'website' }],
    // A 1200×630 card for links shared in search, chat and social networks.
    ['meta', { property: 'og:image', content: absoluteUrl('/og-image.png') }],
    ['meta', { property: 'og:image:width', content: '1200' }],
    ['meta', { property: 'og:image:height', content: '630' }],
    ['meta', { property: 'og:image:alt', content: 'KUA — Kubernetes and multi-cloud desktop dashboard' }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: absoluteUrl('/og-image.png') }],
    ['link', { rel: 'icon', href: `${base}favicon.png` }],
  ],

  transformHead({ page, title, description, pageData }) {
    if (page === '404.md') return []
    // Internal pages stay reachable by link but out of search results.
    if (isNoindex(page)) return [['meta', { name: 'robots', content: 'noindex, follow' }]]

    const route = pageRoute(page)
    const canonical = absoluteUrl(route)
    const alternate = translatedPage(page)
    const entries = [
      ['meta', { name: 'description', content: description }],
      ['meta', { property: 'og:title', content: title }],
      ['meta', { property: 'og:description', content: description }],
      ['meta', { property: 'og:url', content: canonical }],
      ['meta', { name: 'twitter:title', content: title }],
      ['meta', { name: 'twitter:description', content: description }],
      ['link', { rel: 'canonical', href: canonical }],
    ]

    if (hasPage(alternate)) {
      const englishPage = page.startsWith('es/') ? alternate : page
      const spanishPage = page.startsWith('es/') ? page : alternate
      entries.push(
        ['link', { rel: 'alternate', hreflang: 'en', href: absoluteUrl(pageRoute(englishPage)) }],
        ['link', { rel: 'alternate', hreflang: 'es', href: absoluteUrl(pageRoute(spanishPage)) }],
        ['link', { rel: 'alternate', hreflang: 'x-default', href: absoluteUrl(pageRoute(englishPage)) }],
      )
    }

    entries.push([
      'script',
      { type: 'application/ld+json' },
      pageSchema({ page, url: canonical, title, language: page.startsWith('es/') ? 'es' : 'en', frontmatter: pageData?.frontmatter }),
    ])

    return entries
  },

  locales: {
    root: {
      label: 'English',
      lang: 'en',
    },
    es: {
      label: 'Español',
      lang: 'es',
      link: '/es/',
      themeConfig: {
        nav: esNav,
        sidebar: esSidebar,
      },
    },
  },

  themeConfig: {
    logo: '/logo.png',
    siteTitle: 'KuaDashboard',

    nav: enNav,

    sidebar: enSidebar,

    socialLinks: [
      { icon: 'github', link: 'https://github.com/lnavarrocarter/kuadashboard' },
      { icon: { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>' }, link: 'https://github.com/sponsors/lnavarrocarter' },
    ],

    footer: enFooter,

    search: {
      provider: 'local',
    },
  },
})
