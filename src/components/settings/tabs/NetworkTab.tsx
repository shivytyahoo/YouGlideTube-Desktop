import { useEffect, useState } from 'react';
import { SettingsGroup } from '../SettingsGroup';
import { CacheGroup } from './CacheGroup';
import { SettingItem } from '../SettingItem';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import { Select } from '../../ui/Select';
import { TextInput } from '../../ui/TextInput';
import { useBoolPref, usePreference, useNumberPref } from '../../../lib/usePreference';
import { getString } from '../../../lib/i18n/index';
import { SETTINGS } from '../../../lib/settings/schema';

export function NetworkTab() {
  const [bufferProfile, setBufferProfile] = usePreference(SETTINGS.BUFFER_PROFILE, 'STABLE');
  const [minBuffer, setMinBuffer] = useNumberPref(SETTINGS.MIN_BUFFER_MS, 30000);
  const [maxBuffer, setMaxBuffer] = useNumberPref(SETTINGS.MAX_BUFFER_MS, 50000);
  const [playbackBuffer, setPlaybackBuffer] = useNumberPref(SETTINGS.BUFFER_FOR_PLAYBACK_MS, 2500);
  const [rebufferBuffer, setRebufferBuffer] = useNumberPref(SETTINGS.BUFFER_FOR_PLAYBACK_AFTER_REBUFFER_MS, 5000);
  const [diskReadAhead, setDiskReadAhead] = useBoolPref(SETTINGS.DISK_READ_AHEAD, true);
  const [longReadAhead, setLongReadAhead] = useBoolPref(SETTINGS.LONG_READ_AHEAD, false);
  const [remoteSignatures, setRemoteSignatures] = useBoolPref(SETTINGS.REMOTE_SIGNATURE_FALLBACK, true);
  const [preferIpv4, setPreferIpv4] = useBoolPref(SETTINGS.PREFER_IPV4, false);
  const [proxyEnabled, setProxyEnabled] = useBoolPref(SETTINGS.PROXY_ENABLED, false);
  const [proxyType, setProxyType] = usePreference(SETTINGS.PROXY_TYPE, 'http');
  const [proxyHost, setProxyHost] = usePreference(SETTINGS.PROXY_HOST, '');
  const [proxyPort, setProxyPort] = usePreference(SETTINGS.PROXY_PORT, '8080');
  const [proxyUser, setProxyUser] = usePreference(SETTINGS.PROXY_USERNAME, '');
  const [proxyPass, setProxyPass] = usePreference(SETTINGS.PROXY_PASSWORD, '');
  const [localPort, setLocalPort] = useState(proxyPort);
  const [localHost, setLocalHost] = useState(proxyHost);
  // The stored values arrive after mount (and can change on restore), so the
  // fields follow them instead of keeping the first render's seed and
  // overwriting the real host/port on blur.
  useEffect(() => { setLocalHost(proxyHost); }, [proxyHost]);
  useEffect(() => { setLocalPort(proxyPort); }, [proxyPort]);

  // What the player actually uses for the chosen profile, mirroring its
  // normalization, so a preset never hides its numbers and Long read-ahead
  // never silently overrides the maximum.
  const bufferProfiles: Record<string, { minMs: number; maxMs: number; startupMs: number; rebufferMs: number }> = {
    AGGRESSIVE: { minMs: 5000, maxMs: 30000, startupMs: 500, rebufferMs: 2500 },
    STABLE: { minMs: 30000, maxMs: 50000, startupMs: 2500, rebufferMs: 5000 },
    DATASAVER: { minMs: 12000, maxMs: 25000, startupMs: 1500, rebufferMs: 5000 },
    CUSTOM: { minMs: minBuffer, maxMs: maxBuffer, startupMs: playbackBuffer, rebufferMs: rebufferBuffer },
  };
  const chosenBuffer = bufferProfiles[bufferProfile] ?? bufferProfiles.STABLE!;
  const effectiveMinMs = Math.min(120000, Math.max(5000, chosenBuffer.minMs));
  const effectiveMaxMs = Math.min(120000, Math.max(25000, Math.max(longReadAhead ? 120000 : chosenBuffer.maxMs, effectiveMinMs)));
  const effectiveStartupMs = Math.min(5000, Math.max(500, chosenBuffer.startupMs));
  const effectiveRebufferMs = Math.min(10000, Math.max(2500, chosenBuffer.rebufferMs));
  const ms = (value: number) => value.toLocaleString('en-US');

  return (
    <div className="space-y-6 pb-8">
      <SettingsGroup title={getString('settings_group_buffer_profile')}>
        <SettingItem title={getString('settings_buffering_strategy')} description={getString('settings_buffering_strategy_desc')}>
          <Select value={bufferProfile} onChange={setBufferProfile} options={[
            { value: 'AGGRESSIVE', label: getString('settings_buffer_fast_start') }, { value: 'STABLE', label: getString('settings_buffer_balanced') },
            { value: 'DATASAVER', label: getString('settings_buffer_data_saver') }, { value: 'CUSTOM', label: getString('settings_option_custom') },
          ]} />
        </SettingItem>
        <SettingItem
          title={getString('settings_buffer_effective')}
          description={
            getString('settings_buffer_effective_desc', ms(effectiveMinMs), ms(effectiveMaxMs), ms(effectiveStartupMs), ms(effectiveRebufferMs))
            + (longReadAhead ? ` ${getString('settings_buffer_long_read_ahead_note')}` : '')
          }
        />
        <SettingItem title={getString('settings_disk_read_ahead')} description={getString('settings_disk_read_ahead_desc')}>
          <ToggleSwitch checked={diskReadAhead} onChange={setDiskReadAhead} />
        </SettingItem>
        <SettingItem title={getString('settings_long_read_ahead')} description={getString('settings_long_read_ahead_desc')}>
          <ToggleSwitch checked={longReadAhead} onChange={setLongReadAhead} />
        </SettingItem>
      </SettingsGroup>

      {bufferProfile === 'CUSTOM' && (
        <SettingsGroup title={getString('settings_group_custom_buffer')}>
          <SettingItem title={getString('settings_min_buffer')} description={getString('settings_min_buffer_desc')}>
            <Select value={String(minBuffer)} onChange={(v) => setMinBuffer(Number(v))} options={[
              { value: '5000', label: '5,000 ms' }, { value: '12000', label: '12,000 ms' },
              { value: '20000', label: '20,000 ms' }, { value: '30000', label: '30,000 ms' }, { value: '50000', label: '50,000 ms' },
            ]} />
          </SettingItem>
          <SettingItem title={getString('settings_max_buffer')} description={getString('settings_max_buffer_desc')}>
            <Select value={String(maxBuffer)} onChange={(v) => setMaxBuffer(Number(v))} options={[
              { value: '25000', label: '25,000 ms' }, { value: '30000', label: '30,000 ms' },
              { value: '50000', label: '50,000 ms' }, { value: '80000', label: '80,000 ms' }, { value: '120000', label: '120,000 ms' },
            ]} />
          </SettingItem>
          <SettingItem title={getString('settings_startup_prebuffer')} description={getString('settings_startup_prebuffer_desc')}>
            <Select value={String(playbackBuffer)} onChange={(v) => setPlaybackBuffer(Number(v))} options={[
              { value: '500', label: '500 ms' }, { value: '1500', label: '1,500 ms' },
              { value: '2500', label: '2,500 ms' }, { value: '5000', label: '5,000 ms' },
            ]} />
          </SettingItem>
          <SettingItem title={getString('settings_rebuffer_recovery')} description={getString('settings_rebuffer_recovery_desc')}>
            <Select value={String(rebufferBuffer)} onChange={(v) => setRebufferBuffer(Number(v))} options={[
              { value: '2500', label: '2,500 ms' }, { value: '5000', label: '5,000 ms' },
              { value: '8000', label: '8,000 ms' }, { value: '10000', label: '10,000 ms' },
            ]} />
          </SettingItem>
        </SettingsGroup>
      )}

      <CacheGroup />

      <SettingsGroup title={getString('settings_group_playback_sources')}>
        <SettingItem title={getString('settings_remote_signature_fallback')} description={getString('settings_remote_signature_fallback_desc')}>
          <ToggleSwitch checked={remoteSignatures} onChange={setRemoteSignatures} />
        </SettingItem>
        <SettingItem title={getString('settings_prefer_ipv4')} description={getString('settings_prefer_ipv4_desc')}>
          <ToggleSwitch checked={preferIpv4} onChange={setPreferIpv4} />
        </SettingItem>
      </SettingsGroup>

      <SettingsGroup title={getString('settings_group_proxy')}>
        <SettingItem title={getString('settings_enable_proxy')} description={getString('settings_enable_proxy_desc')}>
          <ToggleSwitch checked={proxyEnabled} onChange={setProxyEnabled} />
        </SettingItem>
        {proxyEnabled && (
          <>
            <SettingItem title={getString('settings_proxy_protocol')}>
              <Select value={proxyType} onChange={setProxyType} options={[
                { value: 'http', label: 'HTTP' }, { value: 'socks5', label: 'SOCKS5' }, { value: 'socks4', label: 'SOCKS4' },
              ]} />
            </SettingItem>
            <SettingItem title={getString('settings_proxy_host')}>
              <TextInput value={localHost} onChange={setLocalHost} onBlur={() => setProxyHost(localHost)} placeholder="127.0.0.1" className="w-48" />
            </SettingItem>
            <SettingItem title={getString('settings_proxy_port')}>
              <TextInput value={localPort} onChange={setLocalPort} onBlur={() => setProxyPort(localPort)} placeholder="8080" className="w-24" />
            </SettingItem>
            <SettingItem title={getString('settings_proxy_username')} description={getString('settings_proxy_username_desc')}>
              <TextInput value={proxyUser} onChange={setProxyUser} placeholder={getString('settings_proxy_username')} className="w-48" />
            </SettingItem>
            <SettingItem title={getString('settings_proxy_password')}>
              <TextInput value={proxyPass} onChange={setProxyPass} placeholder={getString('settings_proxy_password')} type="password" className="w-48" />
            </SettingItem>
          </>
        )}
      </SettingsGroup>
    </div>
  );
}
