/**
 * Avatars for the places a username is shown: a drawing and a background colour a learner picks from this set. Nothing
 * is uploaded and nothing is derived from the account, so an avatar can't be a photo of someone, hold an address or
 * point at another site. Stored on the profile as "<picture>-<colour>".
 */
export const AVATAR_PICTURES = {
  fox: "Fox",
  cat: "Cat",
  owl: "Owl",
  bear: "Bear",
  panda: "Panda",
  rabbit: "Rabbit",
  frog: "Frog",
  penguin: "Penguin",
  robot: "Robot",
  rocket: "Rocket",
  planet: "Planet",
  mountain: "Mountain",
} as const;
export type AvatarPicture = keyof typeof AVATAR_PICTURES;

export const AVATAR_COLOURS = {
  blue: "Blue",
  teal: "Teal",
  green: "Green",
  yellow: "Yellow",
  coral: "Coral",
  violet: "Violet",
} as const;
export type AvatarColour = keyof typeof AVATAR_COLOURS;

export interface Avatar {
  picture: AvatarPicture;
  colour: AvatarColour;
}

/** The avatar a stored or submitted value names; null when it names none of this set. */
export function parseAvatar(value: unknown): Avatar | null {
  if (typeof value !== "string") return null;
  const [picture, colour, ...rest] = value.split("-");
  return !rest.length && Object.hasOwn(AVATAR_PICTURES, picture!) && Object.hasOwn(AVATAR_COLOURS, colour ?? "")
    ? { picture: picture as AvatarPicture, colour: colour as AvatarColour }
    : null;
}
