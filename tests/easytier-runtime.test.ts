import { describe, expect, it } from 'vitest';
import { easyTierConfig, easyTierEnvironment } from '../server/easytier-runtime.js';

describe('application-only EasyTier transport', () => {
  it('restricts incoming application traffic and keeps credentials out of process arguments', () => {
    const config = easyTierConfig({ port: 18888, networkName: 'sumoer-' + 'a'.repeat(32), networkSecret: 's'.repeat(43), peers: ['tcp://public.easytier.cn:11010'] });
    expect(config).toContain('no_tun = true');
    expect(config).toContain('tcp_whitelist = ["18888"]');
    expect(config).toContain('udp_whitelist = ["0"]');
    expect(config).toContain('relay_network_whitelist = ""');
    expect(config).toContain('enable_exit_node = false');
    expect(config).toContain('network_secret = "' + 's'.repeat(43) + '"');
    expect(config).not.toContain('proxy_network');
  });
  it.each([0, 65536, NaN, 1.2])('rejects invalid application port %s', port => {
    expect(() => easyTierConfig({ port, networkName: 'sumoer-' + 'a'.repeat(32), networkSecret: 's'.repeat(43), peers: [] })).toThrow();
  });
  it('rejects injected configuration and unapproved bootstrap addresses', () => {
    const input = { port: 18888, networkName: 'sumoer-' + 'a'.repeat(32), networkSecret: 's'.repeat(43), peers: ['tcp://public.easytier.cn:11010'] };
    expect(() => easyTierConfig({ ...input, networkSecret: '\n[flags]\nno_tun=false' })).toThrow();
    expect(() => easyTierConfig({ ...input, peers: ['tcp://user:password@elsewhere.invalid:80'] })).toThrow();
  });
  it('never passes provider keys or ET environment overrides to the network child', () => {
    expect(easyTierEnvironment({ SystemRoot: 'C:/Windows', TEMP: 'C:/Temp', DEEPSEEK_API_KEY: 'private', ARK_API_KEY: 'private', ET_NO_TUN: 'false', ET_EXIT_NODES: '10.0.0.1' })).toEqual({ SystemRoot: 'C:/Windows', TEMP: 'C:/Temp' });
  });
});
