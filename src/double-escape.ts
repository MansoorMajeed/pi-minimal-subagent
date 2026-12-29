import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";

// Matches the window Pi uses for its own double-Escape shortcut.
const WINDOW_MS = 500;

export interface DoubleEscapeOptions {
	isActive: () => boolean;
	isEditorReady: () => boolean;
	onDoubleEscape: () => void;
	now?: () => number;
}

/**
 * Raw input listeners see every key before Pi's focused component does, so only
 * presses that land in the editor count. The first press passes through to Pi.
 */
export function createDoubleEscape({ isActive, isEditorReady, onDoubleEscape, now = Date.now }: DoubleEscapeOptions) {
	let firstPressAt: number | undefined;
	let swallowUntil = 0;
	return (data: string): { consume: true } | undefined => {
		if (!matchesKey(data, "escape") || isKeyRelease(data) || isKeyRepeat(data)) return;
		if (!isEditorReady()) {
			firstPressAt = undefined;
			return;
		}
		const time = now();
		// Pi remembers the first press, so an extra one here would open /tree.
		if (time < swallowUntil) return { consume: true };
		if (!isActive()) {
			firstPressAt = undefined;
			return;
		}
		if (firstPressAt === undefined || time - firstPressAt >= WINDOW_MS) {
			firstPressAt = time;
			return;
		}
		firstPressAt = undefined;
		swallowUntil = time + WINDOW_MS;
		onDoubleEscape();
		return { consume: true };
	};
}
