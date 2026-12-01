/**
 * Android's guest greeting, by hour of day (`GuestTaste.greetingPart`):
 * morning 5–10, afternoon 11–16, evening 17–21, night otherwise.
 */
export type GreetingPart = "morning" | "afternoon" | "evening" | "night";

export function guestGreetingPart(hour: number): GreetingPart {
  if (hour >= 5 && hour <= 10) return "morning";
  if (hour >= 11 && hour <= 16) return "afternoon";
  if (hour >= 17 && hour <= 21) return "evening";
  return "night";
}
