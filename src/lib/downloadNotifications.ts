import { showDownloadNotification } from "./api/downloads";
import { SETTINGS } from "./settings/schema";
import { useAppSettingsStore } from "../store/useAppSettingsStore";

/** A system notification for a download that ended while the app was in the
 *  background, when the user wants them. */
export function notifyDownloadInBackground(title: string, body: string): void {
  const values = useAppSettingsStore.getState().values;
  const enabled = values[SETTINGS.NOTIFICATIONS_ENABLED] !== "false"
    && values[SETTINGS.DOWNLOAD_NOTIFICATIONS] !== "false";
  if (!enabled || document.hasFocus()) return;
  void showDownloadNotification(title, body).catch(() => {});
}
