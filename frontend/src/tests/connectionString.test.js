import { describe, expect, it } from 'vitest'
import { buildConnectionString, parseConnectionString } from '../utils/connectionString'

describe('connection strings (#544)', () => {
  it('splits a MySQL URL into the dialog fields', () => {
    expect(parseConnectionString('mysql://kua_ro:p%40ss@db.example.lan:3307/shop?ssl-mode=VERIFY_CA')).toEqual({
      engine: 'mysql', host: 'db.example.lan', port: '3307', user: 'kua_ro', password: 'p@ss', database: 'shop', socket: '', tls: 'verify-ca',
    })
  })

  it('knows MariaDB, sockets, IPv6 and the other TLS spellings', () => {
    expect(parseConnectionString('mariadb://app@localhost/?socket=/run/mysqld/mysqld.sock&sslmode=disable')).toMatchObject({ engine: 'mariadb', socket: '/run/mysqld/mysqld.sock', tls: 'off', database: '' })
    expect(parseConnectionString('mysql://root@[::1]:3306/')).toMatchObject({ host: '::1', port: '3306' })
    expect(parseConnectionString('mysql://u@h/?ssl=true').tls).toBe('verify')
    expect(parseConnectionString('mysql://u@h/?ssl-mode=REQUIRED').tls).toBe('verify')
    expect(parseConnectionString('mysql://u@h/').tls).toBeNull()
  })

  it('reads and writes PostgreSQL URLs, with libpq sslmode and socket directories (#546)', () => {
    expect(parseConnectionString('postgresql://kua_ro:pw@db.example.lan:5433/shop?sslmode=verify-full')).toMatchObject({ engine: 'postgres', host: 'db.example.lan', port: '5433', database: 'shop', tls: 'verify' })
    expect(parseConnectionString('postgres://u@h/db?sslmode=disable').tls).toBe('off')
    expect(parseConnectionString('postgres://u@h/db?sslmode=verify-ca').tls).toBe('verify-ca')
    expect(parseConnectionString('postgres://u@h/db?sslmode=require').tls).toBe('verify')
    expect(parseConnectionString('postgresql://app@/shop?host=/var/run/postgresql')).toMatchObject({ engine: 'postgres', host: '', socket: '/var/run/postgresql', database: 'shop' })
    expect(buildConnectionString({ engine: 'postgres', host: 'db', port: '5432', user: 'kua_ro', database: 'shop', tls: 'verify-ca' })).toBe('postgresql://kua_ro@db:5432/shop?sslmode=verify-ca')
    const socket = buildConnectionString({ engine: 'postgres', user: 'app', database: 'shop', socket: '/var/run/postgresql', tls: 'verify' })
    expect(socket).toBe('postgresql://app@/shop?host=%2Fvar%2Frun%2Fpostgresql')
    expect(parseConnectionString(socket)).toMatchObject({ socket: '/var/run/postgresql', user: 'app' })
  })

  it('refuses what is not a MySQL URL', () => {
    expect(() => parseConnectionString('')).toThrow('empty')
    expect(() => parseConnectionString('db.example.lan:3306')).toThrow()
    // MongoDB (#548) and SQL Server (#627) have their own schemes now; an engine KUA does not know is refused.
    expect(() => parseConnectionString('oracle://u@h/db')).toThrow('scheme')
  })

  it('builds the URL back, without the password unless asked', () => {
    const fields = { engine: 'mariadb', host: 'db', port: '3307', user: 'kua ro', password: 'secret', database: 'shop', tls: 'off' }
    expect(buildConnectionString(fields)).toBe('mariadb://kua%20ro@db:3307/shop?ssl-mode=DISABLED')
    expect(buildConnectionString(fields, { withPassword: true })).toContain('kua%20ro:secret@')
    expect(parseConnectionString(buildConnectionString(fields, { withPassword: true }))).toMatchObject({ user: 'kua ro', password: 'secret', tls: 'off' })
  })

  it('SQL Server (#627): ADO.NET, JDBC and sqlserver:// strings, and ADO.NET back', () => {
    expect(parseConnectionString('Server=tcp:kua.database.windows.net,1433;Initial Catalog=shop;Persist Security Info=False;User ID=kua;Password={p;w=d};Encrypt=True;TrustServerCertificate=False;Connection Timeout=30;')).toEqual({
      engine: 'mssql', host: 'kua.database.windows.net', port: '1433', user: 'kua', password: 'p;w=d', database: 'shop', socket: '', tls: 'verify', mssqlInstance: '',
    })
    expect(parseConnectionString('Data Source=srv\\SQLEXPRESS;Database=shop;User Id=sa;Password=x;Encrypt=false')).toMatchObject({ host: 'srv', port: '', mssqlInstance: 'SQLEXPRESS', tls: 'off' })
    expect(parseConnectionString('jdbc:sqlserver://db.local:1433;databaseName=shop;user=kua;password=pw;encrypt=true;trustServerCertificate=true')).toMatchObject({ engine: 'mssql', host: 'db.local', port: '1433', database: 'shop', tls: 'verify-ca' })
    expect(parseConnectionString('jdbc:sqlserver://db.local\\INST;databaseName=shop;authentication=ActiveDirectoryPassword')).toMatchObject({ mssqlInstance: 'INST', mssqlAuth: 'entra-password' })
    expect(parseConnectionString('sqlserver://kua:pw@db.local:1433/shop?instance=SQLEXPRESS&encrypt=false')).toMatchObject({ engine: 'mssql', user: 'kua', password: 'pw', mssqlInstance: 'SQLEXPRESS', tls: 'off' })
    // Windows integrated security signs in as this computer's user: KUA does not.
    expect(() => parseConnectionString('Server=x;Integrated Security=SSPI')).toThrow('invalid')
    const fields = { engine: 'mssql', host: 'db.local', port: '1433', user: 'kua', password: 'p;w', database: 'shop', tls: 'verify', mssqlInstance: 'INST' }
    expect(buildConnectionString(fields)).toBe('Server=tcp:db.local\\INST,1433;Database=shop;User ID=kua;Encrypt=True;TrustServerCertificate=False')
    expect(parseConnectionString(buildConnectionString(fields, { withPassword: true }))).toMatchObject({ ...fields, socket: '' })
  })
})
