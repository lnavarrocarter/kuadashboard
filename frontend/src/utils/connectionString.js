// Connection strings of the connect dialog (#544): a URL splits into the dialog's fields and the
// fields make a URL again. MySQL, MariaDB and PostgreSQL (#546), Redis (#547) and MongoDB (#548);
// each engine of epic #552 adds its scheme. SQL Server (#627) reads ADO.NET (Server=…;Database=…),
// JDBC (jdbc:sqlserver://…;databaseName=…) and sqlserver:// URLs, and writes ADO.NET.

const SCHEMES = { 'mysql:': 'mysql', 'mysqlx:': 'mysql', 'mariadb:': 'mariadb', 'postgres:': 'postgres', 'postgresql:': 'postgres', 'redis:': 'redis', 'rediss:': 'redis' }

// ssl-mode (MySQL clients), sslmode (libpq style) and ssl=false/true, as KUA's three TLS modes.
function tlsFrom(params) {
  const mode = String(params.get('ssl-mode') || params.get('sslmode') || params.get('ssl_mode') || '').toUpperCase().replace(/-/g, '_')
  if (['DISABLED', 'DISABLE', 'OFF', 'FALSE'].includes(mode)) return 'off'
  if (mode === 'VERIFY_CA') return 'verify-ca'
  // libpq's allow, prefer and require do not check the certificate; KUA always does, by name.
  if (mode) return 'verify'
  const ssl = params.get('ssl')
  if (ssl !== null) return ['0', 'false', 'off'].includes(ssl.toLowerCase()) ? 'off' : 'verify'
  return null
}

const SSL_MODE = { off: 'DISABLED', 'verify-ca': 'VERIFY_CA', verify: 'VERIFY_IDENTITY' }
const LIBPQ_SSL_MODE = { off: 'disable', 'verify-ca': 'verify-ca', verify: 'verify-full' }

/**
 * The fields of a MySQL, MariaDB or PostgreSQL URL: { engine, host, port, user, password, database, socket, tls }.
 * PostgreSQL names its socket directory in the host parameter (libpq), e.g. postgres:///shop?host=/var/run/postgresql.
 * Throws an Error with a message for the dialog when the text is not such a URL.
 */
export function parseConnectionString(text) {
  const raw = String(text || '').trim()
  if (!raw) throw new Error('empty')
  if (/^mongodb(\+srv)?:/i.test(raw)) return parseMongo(raw)
  if (/^jdbc:sqlserver:/i.test(raw) || (/^[^=;:/]+=/.test(raw) && /(^|;)\s*(server|data source|address|addr)\s*=/i.test(raw))) return parseMssql(raw)
  if (/^(sqlserver|mssql):\/\//i.test(raw)) return parseMssqlUrl(raw)
  let url
  // libpq allows a user with no host (postgresql://app@/shop?host=/run/postgresql); URL does not.
  const noHost = /^postgres(ql)?:\/\/[^/@?#]+@\//i.test(raw)
  try { url = new URL(noHost ? raw.replace('@/', '@localhost/') : raw) } catch { throw new Error('invalid') }
  const engine = SCHEMES[url.protocol]
  if (!engine) throw new Error('scheme')
  const params = url.searchParams
  const hostParam = params.get('host') || ''
  const socket = params.get('socket') || params.get('socketPath') || (engine === 'postgres' && hostParam.startsWith('/') ? hostParam : '')
  const fields = {
    engine,
    host: noHost ? '' : decodeURIComponent(url.hostname || '').replace(/^\[(.*)\]$/, '$1'),
    port: url.port || '',
    user: decodeURIComponent(url.username || ''),
    password: decodeURIComponent(url.password || ''),
    database: decodeURIComponent((url.pathname || '').replace(/^\//, '').split('/')[0] || ''),
    socket,
    // Redis (#547): rediss:// is TLS, redis:// plain; the path is the database number.
    tls: engine === 'redis' ? (url.protocol === 'rediss:' ? 'verify' : 'off') : tlsFrom(params),
  }
  if (!fields.host && !fields.socket) throw new Error('host')
  return fields
}

/**
 * MongoDB (#548): several hosts (mongodb://a:27017,b:27017/app?replicaSet=rs0), or one SRV name
 * (mongodb+srv://cluster0.example.net). WHATWG URL does not take a comma-separated host list,
 * so the parts are cut by hand. Adds mongoMode (standalone, replicaset or srv), mongoHosts (the
 * hosts after the first), replicaSet and authSource to the fields.
 */
function parseMongo(raw) {
  const match = /^(mongodb(?:\+srv)?):\/\/(?:([^@/?#]*)@)?([^/?#]*)(?:\/([^?#]*))?(?:\?([^#]*))?$/i.exec(raw)
  if (!match) throw new Error('invalid')
  const [, scheme, auth = '', hostList, path = '', query = ''] = match
  const srv = scheme.toLowerCase() === 'mongodb+srv'
  const decode = value => { try { return decodeURIComponent(value) } catch { throw new Error('invalid') } }
  const [user = '', ...passwordParts] = auth ? auth.split(':') : []
  const hosts = hostList.split(',').map(item => item.trim()).filter(Boolean).map(item => {
    const hostMatch = /^\[([^\]]+)\](?::(\d{1,5}))?$|^([^:[\]]+)(?::(\d{1,5}))?$/.exec(item)
    if (!hostMatch) throw new Error('invalid')
    return { host: hostMatch[1] || hostMatch[3], port: hostMatch[2] || hostMatch[4] || '' }
  })
  if (!hosts.length) throw new Error('host')
  if (srv && (hosts.length > 1 || hosts[0].port)) throw new Error('invalid')
  const params = new URLSearchParams(query)
  const flag = name => { const value = params.get(name); return value === null ? null : !['0', 'false', 'off'].includes(value.toLowerCase()) }
  const tlsOn = flag('tls') ?? flag('ssl')
  const database = decode(path.split('/')[0] || '')
  const replicaSet = params.get('replicaSet') || ''
  const insecure = flag('tlsAllowInvalidHostnames') || flag('tlsInsecure')
  return {
    engine: 'mongo',
    host: hosts[0].host,
    port: hosts[0].port,
    user: decode(user),
    password: decode(passwordParts.join(':')),
    database,
    socket: '',
    // mongodb+srv turns TLS on unless the string turns it off; mongodb:// is plain unless it asks for TLS.
    tls: (tlsOn ?? srv) ? (insecure ? 'verify-ca' : 'verify') : 'off',
    mongoMode: srv ? 'srv' : hosts.length > 1 || replicaSet ? 'replicaset' : 'standalone',
    mongoHosts: hosts.slice(1).map(item => `${item.host.includes(':') ? `[${item.host}]` : item.host}${item.port ? `:${item.port}` : ''}`).join(', '),
    replicaSet,
    // Without authSource the user authenticates against the database of the path.
    authSource: params.get('authSource') || database || '',
  }
}

// ADO.NET / JDBC keywords, lower-cased, as the dialog's fields.
const MSSQL_KEYS = {
  server: 'server', 'data source': 'server', address: 'server', addr: 'server', 'network address': 'server', servername: 'server',
  database: 'database', 'initial catalog': 'database', databasename: 'database',
  'user id': 'user', uid: 'user', user: 'user', username: 'user',
  password: 'password', pwd: 'password',
  encrypt: 'encrypt', trustservercertificate: 'trust', 'trust server certificate': 'trust',
  authentication: 'authentication', instancename: 'instance', portnumber: 'port', port: 'port',
  domain: 'domain', integratedsecurity: 'integrated', 'integrated security': 'integrated',
}
const MSSQL_AUTH_OF = { sqlpassword: 'sql', activedirectorypassword: 'entra-password', activedirectoryserviceprincipal: 'entra-service-principal', ntlm: 'ntlm' }

/**
 * SQL Server (#627): "Server=tcp:host,1433;Database=shop;User ID=kua;Password=…;Encrypt=True" (ADO.NET,
 * Azure's form) or "jdbc:sqlserver://host\\INSTANCE:1433;databaseName=shop;encrypt=true". Values may
 * be quoted with { } or quotes. Adds mssqlInstance and mssqlAuth to the fields.
 */
function parseMssql(raw) {
  let text = raw
  const settings = {}
  if (/^jdbc:sqlserver:/i.test(text)) {
    const match = /^jdbc:sqlserver:\/\/([^;]*)(;.*)?$/i.exec(text)
    if (!match) throw new Error('invalid')
    settings.server = match[1]
    text = match[2] || ''
  }
  for (const part of text.match(/(?:[^;{"']|\{[^}]*\}|"[^"]*"|'[^']*')+/g) || []) {
    const at = part.indexOf('=')
    if (at < 0) continue
    const key = part.slice(0, at).trim().toLowerCase()
    const value = part.slice(at + 1).trim().replace(/^\{(.*)\}$|^"(.*)"$|^'(.*)'$/, (_, a, b, c) => a ?? b ?? c)
    if (MSSQL_KEYS[key]) settings[MSSQL_KEYS[key]] = value
  }
  // tcp:host\instance,port — or host:port in JDBC.
  const serverMatch = /^(?:tcp:)?(\[[^\]]+\]|[^\\,:]+)(?:\\([^,:]+))?(?:[,:](\d{1,5}))?$/i.exec(String(settings.server || '').trim())
  if (!serverMatch) throw new Error('host')
  const host = serverMatch[1].replace(/^\[(.*)\]$/, '$1')
  if (!host) throw new Error('host')
  const flag = value => (value === undefined ? null : ['true', 'yes', '1', 'strict', 'mandatory'].includes(String(value).toLowerCase()))
  const encrypt = flag(settings.encrypt)
  const trust = flag(settings.trust)
  const auth = settings.authentication ? MSSQL_AUTH_OF[String(settings.authentication).replace(/\s+/g, '').toLowerCase()] || null : (settings.domain ? 'ntlm' : null)
  if (flag(settings.integrated) || /^sspi$/i.test(String(settings.integrated || ''))) throw new Error('invalid')
  return {
    engine: 'mssql',
    host,
    port: serverMatch[3] || settings.port || '',
    user: settings.user || '',
    password: settings.password || '',
    database: settings.database || '',
    socket: '',
    // Encrypt=False is plain; TrustServerCertificate=True skips the check, which KUA does not do: it asks for the CA.
    tls: encrypt === false ? 'off' : trust ? 'verify-ca' : 'verify',
    mssqlInstance: serverMatch[2] || settings.instance || '',
    ...(auth ? { mssqlAuth: auth } : {}),
  }
}

/** sqlserver://user:password@host:1433/shop?instance=SQLEXPRESS&encrypt=false */
function parseMssqlUrl(raw) {
  let url
  try { url = new URL(raw.replace(/^mssql:/i, 'sqlserver:')) } catch { throw new Error('invalid') }
  const params = url.searchParams
  const host = decodeURIComponent(url.hostname || '').replace(/^\[(.*)\]$/, '$1')
  if (!host) throw new Error('host')
  const encrypt = params.get('encrypt')
  return {
    engine: 'mssql', host, port: url.port || '',
    user: decodeURIComponent(url.username || ''), password: decodeURIComponent(url.password || ''),
    database: decodeURIComponent((url.pathname || '').replace(/^\//, '').split('/')[0] || ''),
    socket: '',
    tls: encrypt !== null && ['false', '0', 'no'].includes(encrypt.toLowerCase()) ? 'off' : 'verify',
    mssqlInstance: params.get('instance') || params.get('instanceName') || '',
  }
}

const quoteAdo = value => (/[;={}'"\s]/.test(value) ? `{${String(value).replace(/}/g, '}}')}}` : value)
function buildMssql({ host = '', port = '', user = '', password = '', database = '', tls = 'verify', mssqlInstance = '', mssqlAuth = 'sql' }, withPassword) {
  const server = `tcp:${host}${mssqlInstance ? `\\${mssqlInstance}` : ''}${port ? `,${port}` : ''}`
  const parts = [`Server=${server}`]
  if (database) parts.push(`Database=${quoteAdo(database)}`)
  if (user) parts.push(`User ID=${quoteAdo(user)}`)
  if (withPassword && password) parts.push(`Password=${quoteAdo(password)}`)
  if (mssqlAuth === 'entra-password') parts.push('Authentication=Active Directory Password')
  if (mssqlAuth === 'entra-service-principal') parts.push('Authentication=Active Directory Service Principal')
  parts.push(`Encrypt=${tls === 'off' ? 'False' : 'True'}`, 'TrustServerCertificate=False')
  return parts.join(';')
}

function buildMongo({ host = '', port = '', user = '', password = '', database = '', tls = '', mongoMode = 'standalone', mongoHosts = '', replicaSet = '', authSource = '' }, withPassword) {
  const srv = mongoMode === 'srv'
  const auth = user ? `${encodeURIComponent(user)}${withPassword && password ? `:${encodeURIComponent(password)}` : ''}@` : ''
  const first = `${host.includes(':') ? `[${host}]` : host}${port && !srv ? `:${port}` : ''}`
  const rest = mongoMode === 'replicaset' ? String(mongoHosts).split(',').map(item => item.trim()).filter(Boolean) : []
  const params = new URLSearchParams()
  if (mongoMode === 'replicaset' && replicaSet) params.set('replicaSet', replicaSet)
  if (authSource && authSource !== database) params.set('authSource', authSource)
  if (srv ? tls === 'off' : tls && tls !== 'off') params.set('tls', tls === 'off' ? 'false' : 'true')
  if (tls === 'verify-ca') params.set('tlsAllowInvalidHostnames', 'true')
  const query = params.toString()
  return `${srv ? 'mongodb+srv' : 'mongodb'}://${auth}${[first, ...rest].join(',')}/${database ? encodeURIComponent(database) : ''}${query ? `?${query}` : ''}`
}

/** A URL from the dialog's fields; the password only when withPassword is true. */
export function buildConnectionString(fields = {}, options = {}) {
  if (fields.engine === 'mongo') return buildMongo(fields, Boolean(options.withPassword))
  if (fields.engine === 'mssql') return buildMssql(fields, Boolean(options.withPassword))
  return buildSqlOrRedis(fields, options)
}

function buildSqlOrRedis({ engine = 'mysql', host = '', port = '', user = '', password = '', database = '', socket = '', tls = '' } = {}, { withPassword = false } = {}) {
  const scheme = engine === 'mariadb' ? 'mariadb' : engine === 'postgres' ? 'postgresql' : engine === 'redis' ? (tls && tls !== 'off' ? 'rediss' : 'redis') : 'mysql'
  const auth = user ? `${encodeURIComponent(user)}${withPassword && password ? `:${encodeURIComponent(password)}` : ''}@` : ''
  const hostPart = host.includes(':') ? `[${host}]` : host
  const params = new URLSearchParams()
  if (engine === 'redis') {
    if (socket) params.set('socket', socket)
  } else if (engine === 'postgres') {
    if (socket) params.set('host', socket)
    else if (tls && LIBPQ_SSL_MODE[tls]) params.set('sslmode', LIBPQ_SSL_MODE[tls])
  } else {
    if (socket) params.set('socket', socket)
    if (tls && SSL_MODE[tls]) params.set('ssl-mode', SSL_MODE[tls])
  }
  const query = params.toString()
  const fallbackHost = socket && engine !== 'postgres' ? 'localhost' : ''
  return `${scheme}://${auth}${hostPart || fallbackHost}${port ? `:${port}` : ''}/${database ? encodeURIComponent(database) : ''}${query ? `?${query}` : ''}`
}
