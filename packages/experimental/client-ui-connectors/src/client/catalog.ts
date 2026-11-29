/** The connector catalog: MCP services with their sign-in kind. */

/** One catalog category, in the order the card shows its chips. */
export type CatalogCategoryId = 'dev' | 'docs' | 'work' | 'design' | 'data' | 'commerce' | 'search'

/** How a catalog entry signs in. */
export type CatalogAuthKind = 'none' | 'oauth' | 'key'

/** Where a key-authenticated connector takes its API key. */
export interface CatalogKeySpec {
  /** Request position carrying the key. */
  readonly location: 'header' | 'query'
  /** Header or query parameter name. */
  readonly name: string
  /** Value prefix before the credential template, when the service needs one. */
  readonly prefix?: string
  /** Page where the reader obtains a key. */
  readonly helpUrl: string
}

/** One connector a service publishes over MCP. */
export interface CatalogEntry {
  /** Stable catalog id, also the configured server name. */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** Catalog category. */
  readonly category: CatalogCategoryId
  /** One-line description of what the connector reaches. */
  readonly about: string
  /** MCP endpoint URL. */
  readonly url: string
  /** How the connector signs in. */
  readonly auth: CatalogAuthKind
  /** Page where the reader registers a private OAuth application, when registration is required. */
  readonly setupUrl?: string
  /** Sign-in flow the connector needs, when it differs from the default browser redirect. */
  readonly oauthFlow?: 'browser' | 'device'
  /** Scopes the connector's authorization asks for, when the service publishes them. */
  readonly scopes?: readonly string[]
  /** Key placement, present exactly for key-authenticated entries. */
  readonly key?: CatalogKeySpec
  /** Extra static headers the endpoint requires. */
  readonly headers?: Readonly<Record<string, string>>
}

/** Categories in display order; the mailbox-only category is not ported. */
export const CATALOG_CATEGORIES: readonly CatalogCategoryId[] = ['dev', 'docs', 'work', 'design', 'data', 'commerce', 'search']

/** Entries the card ranks first on its root view. */
export const RECOMMENDED_CONNECTORS: readonly string[] = ['github', 'notion', 'linear', 'figma', 'slack']

/** Every ported connector, in source order. */
export const CONNECTOR_CATALOG: readonly CatalogEntry[] = [
  {
    id: 'github',
    name: 'GitHub',
    category: 'dev',
    about: 'Repositories, issues, and pull requests',
    url: 'https://api.githubcopilot.com/mcp/',
    auth: 'oauth',
    oauthFlow: 'device',
    scopes: ['repo', 'read:org'],
    setupUrl: 'https://github.com/settings/developers',
  },
  {
    id: 'notion',
    name: 'Notion',
    category: 'docs',
    about: 'Pages, databases, and wiki content',
    url: 'https://mcp.notion.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'linear',
    name: 'Linear',
    category: 'work',
    about: 'Issues, projects, and cycles',
    url: 'https://mcp.linear.app/mcp',
    auth: 'oauth',
  },
  {
    id: 'atlassian',
    name: 'Atlassian',
    category: 'work',
    about: 'Jira issues and Confluence pages',
    url: 'https://mcp.atlassian.com/v1/mcp',
    auth: 'oauth',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    category: 'dev',
    about: 'Errors, traces, and releases',
    url: 'https://mcp.sentry.dev/mcp',
    auth: 'oauth',
  },
  {
    id: 'stripe',
    name: 'Stripe',
    category: 'commerce',
    about: 'Payments, invoices, and customers',
    url: 'https://mcp.stripe.com',
    auth: 'oauth',
  },
  {
    id: 'paypal',
    name: 'PayPal',
    category: 'commerce',
    about: 'Orders, payments, and invoices',
    url: 'https://mcp.paypal.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'square',
    name: 'Square',
    category: 'commerce',
    about: 'Payments, orders, and catalog',
    url: 'https://mcp.squareup.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    category: 'dev',
    about: 'Workers, DNS, and account resources',
    url: 'https://mcp.cloudflare.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'vercel',
    name: 'Vercel',
    category: 'dev',
    about: 'Projects, deployments, and logs',
    url: 'https://mcp.vercel.com',
    auth: 'oauth',
  },
  {
    id: 'supabase',
    name: 'Supabase',
    category: 'data',
    about: 'Databases, tables, and project settings',
    url: 'https://mcp.supabase.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'neon',
    name: 'Neon',
    category: 'data',
    about: 'Postgres databases and branches',
    url: 'https://mcp.neon.tech/mcp',
    auth: 'oauth',
  },
  {
    id: 'figma',
    name: 'Figma',
    category: 'design',
    about: 'Design files, components, and comments',
    url: 'https://mcp.figma.com/mcp',
    auth: 'oauth',
    setupUrl: 'https://www.figma.com/developers/apps',
  },
  {
    id: 'canva',
    name: 'Canva',
    category: 'design',
    about: 'Designs, folders, and exports',
    url: 'https://mcp.canva.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'intercom',
    name: 'Intercom',
    category: 'work',
    about: 'Conversations, contacts, and articles',
    url: 'https://mcp.intercom.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'monday',
    name: 'monday.com',
    category: 'work',
    about: 'Boards, items, and workflows',
    url: 'https://mcp.monday.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'webflow',
    name: 'Webflow',
    category: 'design',
    about: 'Sites, pages, and CMS content',
    url: 'https://mcp.webflow.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'wix',
    name: 'Wix',
    category: 'design',
    about: 'Sites, pages, and site content',
    url: 'https://mcp.wix.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'netlify',
    name: 'Netlify',
    category: 'dev',
    about: 'Sites, deploys, and forms',
    url: 'https://netlify-mcp.netlify.app/mcp',
    auth: 'oauth',
  },
  {
    id: 'airtable',
    name: 'Airtable',
    category: 'data',
    about: 'Bases, tables, and records',
    url: 'https://mcp.airtable.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'dropbox',
    name: 'Dropbox',
    category: 'docs',
    about: 'Files and folders',
    url: 'https://mcp.dropbox.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'zapier',
    name: 'Zapier',
    category: 'work',
    about: 'Zaps and app actions',
    url: 'https://mcp.zapier.com/api/v1/connect',
    auth: 'oauth',
  },
  {
    id: 'clickup',
    name: 'ClickUp',
    category: 'work',
    about: 'Tasks, lists, and docs',
    url: 'https://mcp.clickup.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'todoist',
    name: 'Todoist',
    category: 'work',
    about: 'Tasks and projects',
    url: 'https://ai.todoist.net/mcp',
    auth: 'oauth',
  },
  {
    id: 'miro',
    name: 'Miro',
    category: 'design',
    about: 'Boards and whiteboard items',
    url: 'https://mcp.miro.com/',
    auth: 'oauth',
  },
  {
    id: 'attio',
    name: 'Attio',
    category: 'work',
    about: 'CRM records, lists, and notes',
    url: 'https://mcp.attio.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'postman',
    name: 'Postman',
    category: 'dev',
    about: 'Collections, requests, and workspaces',
    url: 'https://mcp.postman.com/mcp',
    auth: 'oauth',
  },
  {
    id: 'asana',
    name: 'Asana',
    category: 'work',
    about: 'Tasks, projects, and workspaces',
    url: 'https://mcp.asana.com/v2/mcp',
    auth: 'oauth',
    setupUrl: 'https://app.asana.com/0/my-apps',
  },
  {
    id: 'box',
    name: 'Box',
    category: 'docs',
    about: 'Files, folders, and metadata',
    url: 'https://mcp.box.com',
    auth: 'oauth',
    setupUrl: 'https://account.box.com/developers/console',
  },
  {
    id: 'hubspot',
    name: 'HubSpot',
    category: 'work',
    about: 'Contacts, deals, and tickets',
    url: 'https://mcp.hubspot.com/',
    auth: 'oauth',
    setupUrl: 'https://app.hubspot.com/developer/console',
  },
  {
    id: 'slack',
    name: 'Slack',
    category: 'work',
    about: 'Channels and messages',
    url: 'https://mcp.slack.com/mcp',
    auth: 'oauth',
    setupUrl: 'https://api.slack.com/apps',
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    category: 'data',
    about: 'Models, datasets, and Spaces',
    url: 'https://huggingface.co/mcp',
    auth: 'none',
  },
  {
    id: 'exa',
    name: 'Exa',
    category: 'search',
    about: 'Web search for agents',
    url: 'https://mcp.exa.ai/mcp',
    auth: 'none',
  },
  {
    id: 'deepwiki',
    name: 'DeepWiki',
    category: 'docs',
    about: 'Documentation for public code repositories',
    url: 'https://mcp.deepwiki.com/mcp',
    auth: 'none',
  },
  {
    id: 'context7',
    name: 'Context7',
    category: 'docs',
    about: 'Library documentation and code examples',
    url: 'https://mcp.context7.com/mcp',
    auth: 'none',
  },
  {
    id: 'mslearn',
    name: 'Microsoft Learn',
    category: 'docs',
    about: 'Microsoft product documentation',
    url: 'https://learn.microsoft.com/api/mcp',
    auth: 'none',
  },
  {
    id: 'cloudflare-docs',
    name: 'Cloudflare Docs',
    category: 'docs',
    about: 'Cloudflare product documentation',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    auth: 'none',
  },
  {
    id: 'amap',
    name: 'Amap',
    category: 'search',
    about: 'Maps, places, and routes in China',
    url: 'https://mcp.amap.com/mcp',
    auth: 'key',
    key: { location: 'query', name: 'key', helpUrl: 'https://lbs.amap.com/api/mcp-server/create-project-and-key' },
  },
]

/** The catalog keyed by id. */
export const CONNECTOR_CATALOG_BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(
  CONNECTOR_CATALOG.map(entry => [entry.id, entry]),
)

/** Recommended entries in rank order. */
export const RECOMMENDED_ENTRIES: readonly CatalogEntry[] = RECOMMENDED_CONNECTORS.flatMap(
  id => CONNECTOR_CATALOG.filter(entry => entry.id === id),
)

/**
 * Read one catalog entry, failing loud when the catalog no longer holds it.
 * @param id - catalog id.
 * @returns the entry.
 */
export function catalogEntry(id: string): CatalogEntry {
  const entry = CONNECTOR_CATALOG_BY_ID.get(id)
  if (entry === undefined) throw new Error(`connector catalog has no entry ${JSON.stringify(id)}`)
  return entry
}

/**
 * Read one entry's key placement.
 * @param entry - key-authenticated catalog entry.
 * @returns the key placement.
 */
export function catalogKey(entry: CatalogEntry): CatalogKeySpec {
  if (entry.key === undefined) throw new Error(`connector catalog entry ${JSON.stringify(entry.id)} has no key placement`)
  return entry.key
}

/**
 * Credential reference one key-authenticated connector stores its key under.
 * @param id - catalog id.
 * @returns the reference name the entry's template names.
 */
export function catalogKeySecret(id: string): string {
  return `CONNECTOR_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_KEY`
}

/**
 * Endpoint or header value naming a stored key through the credential template.
 * @param entry - key-authenticated catalog entry.
 * @returns the template the manager resolves at request time.
 */
export function catalogKeyTemplate(entry: CatalogEntry): string {
  return `\${credential:${catalogKeySecret(entry.id)}}`
}

/** Server entry a no-sign-in catalog connection writes. */
export interface CatalogNoneServer {
  /** Manager transport for every catalog connector. */
  readonly transport: 'streamable-http'
  /** MCP endpoint URL. */
  readonly url: string
  /** Static headers the endpoint requires, when it declares any. */
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * Build the server entry for a no-sign-in catalog connector.
 * @param entry - catalog entry with no sign-in.
 * @returns the manager server entry.
 */
export function catalogNoneServer(entry: CatalogEntry): CatalogNoneServer {
  return {
    transport: 'streamable-http',
    url: entry.url,
    ...entry.headers === undefined ? {} : { headers: entry.headers },
  }
}
