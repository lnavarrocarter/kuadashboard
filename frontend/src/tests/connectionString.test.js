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

  it('refuses what is not a MySQL URL', () => {
    expect(() => parseConnectionString('')).toThrow('empty')
    expect(() => parseConnectionString('db.example.lan:3306')).toThrow()
    expect(() => parseConnectionString('postgres://u@h/db')).toThrow('scheme')
  })

  it('builds the URL back, without the password unless asked', () => {
    const fields = { engine: 'mariadb', host: 'db', port: '3307', user: 'kua ro', password: 'secret', database: 'shop', tls: 'off' }
    expect(buildConnectionString(fields)).toBe('mariadb://kua%20ro@db:3307/shop?ssl-mode=DISABLED')
    expect(buildConnectionString(fields, { withPassword: true })).toContain('kua%20ro:secret@')
    expect(parseConnectionString(buildConnectionString(fields, { withPassword: true }))).toMatchObject({ user: 'kua ro', password: 'secret', tls: 'off' })
  })
})
