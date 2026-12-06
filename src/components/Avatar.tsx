import React from "react";
import { getAvatarGradient, getInitials, useAvatar } from "../lib/avatars";

interface AvatarProps {
  username: string;
  /** Square size in pixels. Defaults to the CSS-defined 36px. */
  size?: number;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
}

/**
 * Cached Steem avatar with a deterministic initials fallback.
 * The image is only rendered once it has loaded, so there is no broken-image
 * flash and no repeated `steemitimages` requests while navigating.
 */
export const Avatar: React.FC<AvatarProps> = ({
  username,
  size,
  className,
  style,
  title,
}) => {
  const avatar = useAvatar(username);
  const loaded = avatar.status === "loaded" && Boolean(avatar.url);

  const sizeStyle: React.CSSProperties = size
    ? {
        width: size,
        height: size,
        fontSize: `${Math.max(9, Math.round(size * 0.36))}px`,
      }
    : {};

  return (
    <div
      className={`user-avatar${className ? ` ${className}` : ""}`}
      style={{
        background: getAvatarGradient(username),
        ...sizeStyle,
        ...style,
      }}
      title={title ?? (username ? `@${username}` : undefined)}
      aria-label={username ? `@${username} avatar` : undefined}
    >
      {loaded ? (
        <img
          className="user-avatar-img"
          src={avatar.url as string}
          alt=""
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
        />
      ) : (
        <span className="user-avatar-initials">{getInitials(username)}</span>
      )}
    </div>
  );
};
