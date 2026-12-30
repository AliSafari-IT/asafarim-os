/** A learner's avatar beside their username (lib/avatars.ts), or the username's first letter when they picked none. */
import type { ReactNode } from "react";
import { parseAvatar, type AvatarPicture } from "@/lib/avatars";

const INK = "#1f2933";
const eyes = (y: number, dx = 7, r = 2) => (
  <g fill={INK}>
    <circle cx={24 - dx} cy={y} r={r} />
    <circle cx={24 + dx} cy={y} r={r} />
  </g>
);

const PICTURES: Record<AvatarPicture, ReactNode> = {
  fox: (
    <>
      <path d="M9 9l10 6h10l10-6-1 17-14 14L10 26z" fill="#e8743b" />
      <path d="M10 26l9-2 5 8 5-8 9 2-14 14z" fill="#fff" />
      {eyes(23)}
      <circle cx="24" cy="37" r="2.4" fill={INK} />
    </>
  ),
  cat: (
    <>
      <path d="M11 8l9 6h8l9-6v18a13 13 0 0 1-26 0z" fill="#6b7280" />
      <path d="M14 13l4 3-4 3zM34 13l-4 3 4 3z" fill="#f6b8c0" />
      {eyes(24, 6)}
      <path d="M22 29h4l-2 2.5z" fill="#f6b8c0" />
      <path d="M8 28l8 1M8 33l8-1M40 28l-8 1M40 33l-8-1" stroke="#fff" strokeWidth="1.2" strokeLinecap="round" />
    </>
  ),
  owl: (
    <>
      <path d="M11 9l7 4h12l7-4v19a13 13 0 0 1-26 0z" fill="#8a5a3c" />
      <circle cx="17.5" cy="22" r="6.5" fill="#fff" />
      <circle cx="30.5" cy="22" r="6.5" fill="#fff" />
      {eyes(22, 6.5, 3)}
      <path d="M21.5 27h5L24 32z" fill="#f0a830" />
    </>
  ),
  bear: (
    <>
      <circle cx="13" cy="14" r="5" fill="#7a4b2a" />
      <circle cx="35" cy="14" r="5" fill="#7a4b2a" />
      <circle cx="24" cy="25" r="14" fill="#9c6238" />
      <ellipse cx="24" cy="31" rx="6.5" ry="5" fill="#f1d9bd" />
      {eyes(23, 6)}
      <ellipse cx="24" cy="29" rx="2.6" ry="1.9" fill={INK} />
    </>
  ),
  panda: (
    <>
      <circle cx="13" cy="13" r="5" fill={INK} />
      <circle cx="35" cy="13" r="5" fill={INK} />
      <circle cx="24" cy="25" r="14" fill="#fff" />
      <ellipse cx="17.5" cy="23.5" rx="4" ry="4.8" fill={INK} />
      <ellipse cx="30.5" cy="23.5" rx="4" ry="4.8" fill={INK} />
      <circle cx="18" cy="23" r="1.5" fill="#fff" />
      <circle cx="30" cy="23" r="1.5" fill="#fff" />
      <ellipse cx="24" cy="31" rx="2.6" ry="1.9" fill={INK} />
    </>
  ),
  rabbit: (
    <>
      <rect x="14" y="4" width="7" height="20" rx="3.5" fill="#fff" />
      <rect x="27" y="4" width="7" height="20" rx="3.5" fill="#fff" />
      <rect x="16" y="7" width="3" height="13" rx="1.5" fill="#f6b8c0" />
      <rect x="29" y="7" width="3" height="13" rx="1.5" fill="#f6b8c0" />
      <circle cx="24" cy="29" r="12" fill="#fff" />
      {eyes(27, 5)}
      <path d="M22 31h4l-2 2.5z" fill="#e58a96" />
    </>
  ),
  frog: (
    <>
      <circle cx="15" cy="15" r="6" fill="#4e9a51" />
      <circle cx="33" cy="15" r="6" fill="#4e9a51" />
      <ellipse cx="24" cy="27" rx="15" ry="12" fill="#5fb562" />
      <circle cx="15" cy="15" r="3.6" fill="#fff" />
      <circle cx="33" cy="15" r="3.6" fill="#fff" />
      {eyes(15, 9)}
      <path d="M15 29q9 7 18 0" fill="none" stroke={INK} strokeWidth="2" strokeLinecap="round" />
    </>
  ),
  penguin: (
    <>
      <path d="M24 7c9 0 13 7 13 17s-5 16-13 16-13-6-13-16S15 7 24 7z" fill="#2f3b4c" />
      <path d="M24 18c2-4 9-4 9 3 0 10-4 16-9 16s-9-6-9-16c0-7 7-7 9-3z" fill="#fff" />
      {eyes(21, 4.5)}
      <path d="M20.5 25h7L24 29.5z" fill="#f0a830" />
    </>
  ),
  robot: (
    <>
      <path d="M24 6v7" stroke={INK} strokeWidth="2" />
      <circle cx="24" cy="6.5" r="2.5" fill="#e8743b" />
      <rect x="7" y="21" width="4" height="9" rx="2" fill="#7c8a9a" />
      <rect x="37" y="21" width="4" height="9" rx="2" fill="#7c8a9a" />
      <rect x="11" y="13" width="26" height="24" rx="6" fill="#dfe6ee" />
      <rect x="15" y="18" width="18" height="9" rx="4.5" fill="#2f3b4c" />
      <circle cx="20" cy="22.5" r="2.2" fill="#6fe0d2" />
      <circle cx="28" cy="22.5" r="2.2" fill="#6fe0d2" />
      <path d="M19 32h10" stroke={INK} strokeWidth="2" strokeLinecap="round" />
    </>
  ),
  rocket: (
    <>
      <path d="M17 26l-6 6v6l7-4zM31 26l6 6v6l-7-4z" fill="#d9503f" />
      <path d="M20 35h8l-4 8z" fill="#f0a830" />
      <path d="M24 5c6 5 8 11 8 18 0 5-2 9-3 12H19c-1-3-3-7-3-12 0-7 2-13 8-18z" fill="#fff" />
      <path d="M24 5c3 2.5 5 5.3 6.3 8.5H17.7C19 10.3 21 7.5 24 5z" fill="#d9503f" />
      <circle cx="24" cy="22" r="4" fill="#2f6f9f" stroke="#c4d0dc" strokeWidth="1.5" />
    </>
  ),
  planet: (
    <>
      <circle cx="24" cy="24" r="12" fill="#f0a830" />
      <path d="M13 20q11 4 22 0M12.5 27q11.5 4 23 0" fill="none" stroke="#d98324" strokeWidth="2.5" />
      <path
        d="M13.5 28.5C6 33 5 36 8 36.5c5 .8 17-5 24-11 6-5 9-9.5 7-11-1.4-1-4.5 0-8 1.7"
        fill="none"
        stroke="#fff"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
      <circle cx="9" cy="12" r="1.3" fill="#fff" />
      <circle cx="38" cy="36" r="1.3" fill="#fff" />
    </>
  ),
  mountain: (
    <>
      <circle cx="34" cy="13" r="5" fill="#fbe08a" />
      <path d="M3 40l13-22 9 14 5-7 15 15z" fill="#4a6578" />
      <path d="M16 18l5 8-3-1-2 3-2.5-3-2.5 1z" fill="#fff" />
      <path d="M0 40q24-8 48 0v8H0z" fill="#3f7d5a" />
    </>
  ),
};

export function AvatarPictureSvg({ picture }: { picture: AvatarPicture }) {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      {PICTURES[picture]}
    </svg>
  );
}

/** Decorative: the username is always written beside it. */
export function LearnerAvatar({ avatar, username }: { avatar: string | null; username: string }) {
  const a = parseAvatar(avatar);
  return (
    <span
      className="learner-avatar"
      data-colour={a?.colour}
      data-testid="learner-avatar"
      data-avatar={avatar ?? ""}
      aria-hidden="true"
    >
      {a ? <AvatarPictureSvg picture={a.picture} /> : username.replace(/^_+/, "").charAt(0).toUpperCase()}
    </span>
  );
}
