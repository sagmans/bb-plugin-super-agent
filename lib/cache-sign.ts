/**
 * Which sign stands for each prompt cache state, as a style sheet.
 *
 * The Prompt Cache Timer plugin puts one badge per thread into bb's row
 * metadata and marks it with `data-cache-state`. The sheet hides that badge's
 * clock and text, and every other plugin's item, and draws one icon instead.
 * Without that plugin there is no badge, and the sign takes no space.
 */

const CACHE_SIGN_ATTRIBUTE = "data-super-agent-cache-sign";

interface CacheSign {
  icon: string;
  /** Body of the sign's keyframes; null keeps the icon still. */
  motion: string | null;
  duration: string;
}

const CLEAN_CONTEXT: CacheSign = {
  icon: "🌱",
  motion: "50% { transform: rotate(12deg); }",
  duration: "3.6s",
};

const CACHE_SIGNS: Readonly<Record<string, CacheSign>> = {
  active: {
    icon: "⚡",
    motion: "50% { opacity: 0.35; transform: scale(0.85); }",
    duration: "1.1s",
  },
  warm: {
    icon: "🔥",
    motion: "50% { transform: scale(1.08, 1.14) rotate(-3deg); }",
    duration: "2.4s",
  },
  expiring: {
    icon: "⏳",
    motion: "0%, 70% { transform: rotate(0); } 90%, 100% { transform: rotate(180deg); }",
    duration: "3s",
  },
  expired: { icon: "❄️", motion: null, duration: "0s" },
  reset: CLEAN_CONTEXT,
  none: CLEAN_CONTEXT,
};

function signRules(state: string, sign: CacheSign): string {
  const animation =
    sign.motion === null
      ? ""
      : ` animation: super-agent-cache-${state} ${sign.duration} ease-in-out infinite;`;
  const rule = `[${CACHE_SIGN_ATTRIBUTE}] [data-cache-state="${state}"]::before { content: "${sign.icon}";${animation} }`;
  return sign.motion === null
    ? rule
    : `${rule}\n@keyframes super-agent-cache-${state} { ${sign.motion} }`;
}

const CACHE_SIGN_CSS = `
[${CACHE_SIGN_ATTRIBUTE}]:not(:has([data-cache-state])) { display: none; }
[${CACHE_SIGN_ATTRIBUTE}] [data-thread-row-metadata] { overflow: visible; justify-content: center; }
[${CACHE_SIGN_ATTRIBUTE}] [data-thread-row-metadata] > :not(:has([data-cache-state])),
[${CACHE_SIGN_ATTRIBUTE}] [data-cache-state] > * { display: none; }
[${CACHE_SIGN_ATTRIBUTE}] [data-cache-state]::before { display: inline-block; font-size: 12px; line-height: 1; }
${Object.entries(CACHE_SIGNS)
  .map(([state, sign]) => signRules(state, sign))
  .join("\n")}
@media (prefers-reduced-motion: reduce) { [${CACHE_SIGN_ATTRIBUTE}] [data-cache-state]::before { animation: none; } }
`;

export { CACHE_SIGN_ATTRIBUTE, CACHE_SIGN_CSS, CACHE_SIGNS };
