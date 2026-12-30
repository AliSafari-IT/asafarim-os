/** Pick an avatar: a drawing and a colour. The drawings take the chosen colour at once (CSS :has), without a script. */
import { saveAvatarAction } from "@/app/account/profile-actions";
import { AvatarPictureSvg } from "@/components/Avatar";
import { AVATAR_COLOURS, AVATAR_PICTURES, parseAvatar, type AvatarPicture } from "@/lib/avatars";

export function AvatarForm({ avatar }: { avatar: string | null }) {
  const now = parseAvatar(avatar);
  return (
    <form action={saveAvatarAction} className="avatar-form" data-testid="avatar-form">
      <fieldset>
        <legend>Picture</legend>
        <div className="avatar-choices">
          <label className="avatar-choice">
            <input type="radio" name="picture" value="" defaultChecked={!now} />
            <span className="learner-avatar" aria-hidden="true">
              A
            </span>
            <span className="visually-hidden">First letter of your username</span>
          </label>
          {Object.entries(AVATAR_PICTURES).map(([key, name]) => (
            <label key={key} className="avatar-choice" title={name}>
              <input type="radio" name="picture" value={key} defaultChecked={now?.picture === key} />
              <span className="learner-avatar" data-tinted="" aria-hidden="true">
                <AvatarPictureSvg picture={key as AvatarPicture} />
              </span>
              <span className="visually-hidden">{name}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Colour</legend>
        <div className="avatar-choices">
          {Object.entries(AVATAR_COLOURS).map(([key, name]) => (
            <label key={key} className="avatar-choice" title={name}>
              <input type="radio" name="colour" value={key} defaultChecked={(now?.colour ?? "blue") === key} />
              <span className="learner-avatar" data-colour={key} aria-hidden="true" />
              <span className="visually-hidden">{name}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <button type="submit">Save avatar</button>
    </form>
  );
}
