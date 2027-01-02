import { join } from 'node:path'
import { vitepress } from 'ogier/adapters'
import { dark } from 'ogier/themes'
import { defineConfig } from 'vitepress'
import llmstxt from 'vitepress-plugin-llms'
import { docsMarkdown } from './shared/markdown.ts'

const indexMdRegex = /index\.md$/
const mdRegex = /\.md$/
const trailingSlashRegex = /\/$/

const hostname = 'https://feedcanon.dev'
const og = vitepress({
  site: { hostname, favicon: { file: join(import.meta.dirname, '../public/favicon.svg') } },
  card: {
    header: {
      text: 'feedcanon',
      icon: { file: join(import.meta.dirname, '../public/favicon.svg') },
    },
    footer: {
      text: 'macieklamberski/feedcanon',
      icon: { file: join(import.meta.dirname, 'github.svg') },
    },
  },
  style: { theme: { ...dark, accent: '#4d9fff' }, background: { pattern: 'dots' } },
})

export default defineConfig({
  title: 'Feedcanon',
  titleTemplate: ':title',
  description:
    'Find the canonical URL for any web feed by comparing actual content. Turn messy feed URLs into their cleanest form.',
  lastUpdated: true,
  markdown: docsMarkdown,
  cleanUrls: true,
  sitemap: {
    hostname,
  },
  vite: {
    plugins: [
      llmstxt({
        excludeIndexPage: false,
        generateLLMsFullTxt: false,
        injectLLMHint: false,
        stripHTML: false,
      }),
    ],
  },
  buildEnd: og.buildEnd,
  transformHead: (context) => {
    const canonicalUrl = `${hostname}/${context.pageData.relativePath}`
      .replace(indexMdRegex, '')
      .replace(mdRegex, '')
      .replace(trailingSlashRegex, '')

    return [['link', { rel: 'canonical', href: canonicalUrl }], ...og.transformHead(context)]
  },
  head: [
    ['link', { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' }],
    ['meta', { property: 'og:site_name', content: 'Feedcanon' }],
    [
      'script',
      { type: 'application/ld+json' },
      JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        name: 'Feedcanon',
        url: hostname,
      }),
    ],
    [
      'script',
      {
        defer: '',
        src: '/beat.js',
        'data-domain': 'feedcanon.dev',
        'data-api': '/beat.json',
      },
    ],
    [
      'script',
      {
        defer: '',
        src: 'https://cdn.highseat.com/script.js',
        'data-site': 'site_j8p4j4779x7z4ruqz6pxh',
      },
    ],
  ],
  themeConfig: {
    outline: {
      level: [2, 3],
    },
    nav: [
      {
        text: 'v3.x',
        items: [
          { text: 'v3.x (Latest)', link: 'https://feedcanon.dev', target: '_self' },
          { text: 'v2.x', link: 'https://v2.feedcanon.dev', target: '_self' },
          { text: 'v1.x', link: 'https://v1.feedcanon.dev', target: '_self' },
        ],
      },
    ],
    sidebar: [
      {
        text: 'Get Started',
        items: [
          { text: 'Introduction', link: '/' },
          { text: 'Quick Start', link: '/quick-start' },
          { text: 'How It Works', link: '/how-it-works' },
        ],
      },
      {
        text: 'Guides',
        items: [
          { text: 'Using Callbacks', link: '/guides/callbacks' },
          {
            text: 'Customization',
            collapsed: false,
            items: [
              { text: 'Data Fetching', link: '/guides/customization/data-fetching' },
              { text: 'Feed Parsing', link: '/guides/customization/feed-parsing' },
              { text: 'URL Rewrites', link: '/guides/customization/url-rewrites' },
              { text: 'URL Probes', link: '/guides/customization/url-probes' },
              { text: 'URL Tiers', link: '/guides/customization/url-tiers' },
            ],
          },
        ],
      },
      {
        text: 'API Reference',
        items: [
          { text: 'findCanonical', link: '/reference/find-canonical' },
          { text: 'Types', link: '/reference/types' },
        ],
      },
      {
        text: 'Migration',
        items: [
          { text: 'From 2.x to 3.x', link: '/migration/v2-to-v3' },
          { text: 'From 1.x to 2.x', link: '/migration/v1-to-v2' },
        ],
      },
    ],
    search: {
      provider: 'local',
    },
    lastUpdated: {
      formatOptions: { dateStyle: 'medium', forceLocale: true },
    },
    socialLinks: [
      {
        icon: 'npm',
        link: 'https://www.npmjs.com/package/feedcanon',
      },
      {
        icon: 'github',
        link: 'https://github.com/macieklamberski/feedcanon',
      },
      {
        icon: 'x',
        link: 'https://x.com/macieklamberski',
      },
    ],
  },
})
