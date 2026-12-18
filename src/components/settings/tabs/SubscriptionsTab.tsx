import { SettingsGroup } from '../SettingsGroup';
import { SettingItem } from '../SettingItem';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import { useBoolPref } from '../../../lib/usePreference';
import { getString } from '../../../lib/i18n/index';
import { SETTINGS } from '../../../lib/settings/schema';

export function SubscriptionsTab() {
  const [shortsContent] = useBoolPref(SETTINGS.SHORTS_CONTENT_ENABLED, true);
  const [subsRefresh, setSubsRefresh] = useBoolPref(SETTINGS.SUBSCRIPTION_REFRESH_ON_STARTUP, false);
  const [subsShowVideos, setSubsShowVideos] = useBoolPref(SETTINGS.SUBSCRIPTION_SHOW_VIDEOS, true);
  const [subsShowShorts, setSubsShowShorts] = useBoolPref(SETTINGS.SUBSCRIPTION_SHOW_SHORTS, true);
  const [subsShowLive, setSubsShowLive] = useBoolPref(SETTINGS.SUBSCRIPTION_SHOW_LIVE, true);
  const [subsHideUnplayable, setSubsHideUnplayable] = useBoolPref(SETTINGS.HIDE_UNPLAYABLE_SUBSCRIPTIONS, false);
  const [subsCollaborations, setSubsCollaborations] = useBoolPref(SETTINGS.SUBSCRIPTION_COLLABORATIONS_ENABLED, true);
  const [subsCheckedCount, setSubsCheckedCount] = useBoolPref(SETTINGS.SUBS_SHOW_CHECKED_VIDEO_COUNT, true);
  const [postsChip, setPostsChip] = useBoolPref(SETTINGS.SUBS_POSTS_CHIP, true);

  return (
    <div className="space-y-6 pb-8">
      <SettingsGroup title={getString('settings_group_subscriptions')}>
        <SettingItem title={getString('settings_refresh_startup')} description={getString('settings_refresh_startup_desc')}><ToggleSwitch checked={subsRefresh} onChange={setSubsRefresh} /></SettingItem>
        <SettingItem title={getString('settings_show_videos')}><ToggleSwitch checked={subsShowVideos} onChange={setSubsShowVideos} /></SettingItem>
        <SettingItem title={getString('settings_show_shorts')} disabled={!shortsContent}><ToggleSwitch checked={subsShowShorts} onChange={setSubsShowShorts} disabled={!shortsContent} /></SettingItem>
        <SettingItem title={getString('settings_show_live')}><ToggleSwitch checked={subsShowLive} onChange={setSubsShowLive} /></SettingItem>
        <SettingItem title={getString('settings_hide_unplayable')} description={getString('settings_hide_unplayable_desc')}><ToggleSwitch checked={subsHideUnplayable} onChange={setSubsHideUnplayable} /></SettingItem>
        <SettingItem title={getString('settings_subs_collaborations')} description={getString('settings_subs_collaborations_desc')}><ToggleSwitch checked={subsCollaborations} onChange={setSubsCollaborations} /></SettingItem>
        <SettingItem title={getString('settings_subs_checked_count')} description={getString('settings_subs_checked_count_desc')}><ToggleSwitch checked={subsCheckedCount} onChange={setSubsCheckedCount} /></SettingItem>
        <SettingItem title={getString('settings_subs_posts_chip')} description={getString('settings_subs_posts_chip_desc')}><ToggleSwitch checked={postsChip} onChange={setPostsChip} /></SettingItem>
      </SettingsGroup>
    </div>
  );
}
