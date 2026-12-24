import { describe, expect, it } from 'vitest'
import { isLocalService, serviceDestination } from '../remote-asr'

describe('isLocalService', () => {
  it.each(['http://127.0.0.1:8000/v1', 'http://localhost/v1', 'http://[::1]:9/v1', 'http://192.168.1.5/v1', 'http://172.20.0.2/v1', 'http://nas:9000', 'http://pc.local/v1'])(
    '%s is local',
    (url) => expect(isLocalService(url)).toBe(true)
  )
  it.each(['https://api.openai.com/v1', 'http://172.32.0.1/v1', 'http://10.example.com/v1', 'http://', 'not a url', ''])('%s is not', (url) =>
    expect(isLocalService(url)).toBe(false)
  )
})

describe('serviceDestination', () => {
  it('is empty for this computer and unfinished addresses', () => {
    for (const url of ['http://127.0.0.1:8000/v1', 'http://localhost:1/v1', 'http://[::1]/v1', '', 'http:/', 'ftp://x/']) {
      expect(serviceDestination(url)).toBeNull()
    }
  })
  it('names the host and flags unencrypted connections', () => {
    expect(serviceDestination('https://api.openai.com/v1')).toEqual({ host: 'api.openai.com', insecure: false })
    expect(serviceDestination('http://192.168.1.5:9000/v1')).toEqual({ host: '192.168.1.5:9000', insecure: true })
  })
})
