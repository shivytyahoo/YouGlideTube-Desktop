import { useEffect, useState } from "react";

import { loadChangelog, type ChangelogRelease } from "../../lib/about/changelog";
import { getString } from "../../lib/i18n/index";
import { useUpdaterStore } from "../../store/useUpdaterStore";
import { Button } from "../ui/Button";

/**
 * "What's new" after an update: the installed version's own changelog, shown once
 * on the first launch after the version changes. The notes come from the bundled
 * changelog files, the same source as Settings → About → Changelog. Mirrors the
 * app's hand-rolled dialog convention (overlay + Escape + `role="dialog"`).
 */
export function WhatsNewDialog() {
  const whatsNewOpen = useUpdaterStore((s) => s.whatsNewOpen);
  const whatsNewVersion = useUpdaterStore((s) => s.whatsNewVersion);
  const dismissWhatsNew = useUpdaterStore((s) => s.dismissWhatsNew);
  // `undefined` while the notes load, `null` when this version has none.
  const [release, setRelease] = useState<ChangelogRelease | null | undefined>(undefined);

  useEffect(() => {
    if (!whatsNewOpen || !whatsNewVersion) return;
    let active = true;
    setRelease(undefined);
    loadChangelog()
      .then((releases) => {
        if (active) setRelease(releases.find((item) => item.version === whatsNewVersion) ?? null);
      })
      .catch(() => {
        if (active) setRelease(null);
      });
    return () => {
      active = false;
    };
  }, [whatsNewOpen, whatsNewVersion]);

  useEffect(() => {
    if (!whatsNewOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismissWhatsNew();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [whatsNewOpen, dismissWhatsNew]);

  // A version with no notes has nothing to show; the store already recorded it.
  useEffect(() => {
    if (whatsNewOpen && release === null) dismissWhatsNew();
  }, [whatsNewOpen, release, dismissWhatsNew]);

  if (!whatsNewOpen || !whatsNewVersion || !release) return null;

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-chrome-black/70 p-4"
      onClick={dismissWhatsNew}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="whats-new-dialog-title"
        onClick={(event) => event.stopPropagation()}
        className="animate-fade-in w-full max-w-md rounded-2xl border border-chrome-neutral-800 bg-surface-container p-6"
      >
        <h2 id="whats-new-dialog-title" className="text-lg font-bold tracking-tight text-chrome-neutral-100">
          {getString("updater_whats_new", whatsNewVersion)}
        </h2>
        {release.date && <p className="mt-1 text-xs tabular-nums text-chrome-neutral-500">{release.date}</p>}

        <div className="mt-4 max-h-80 space-y-4 overflow-y-auto">
          {release.sections.map((section, index) => (
            <div key={`${section.title}-${index}`} className="space-y-1">
              <h3 className="text-xs font-semibold uppercase tracking-widest text-chrome-neutral-500">
                {section.title}
              </h3>
              <ul className="list-disc space-y-1 ps-5 text-sm leading-relaxed text-chrome-neutral-300">
                {section.items.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-6">
          <Button variant="primary" className="w-full" onClick={dismissWhatsNew}>
            {getString("close")}
          </Button>
        </div>
      </div>
    </div>
  );
}
