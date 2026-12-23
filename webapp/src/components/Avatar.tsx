import { useEffect, useState } from "react";
import { Avatar as TguiAvatar } from "@telegram-apps/telegram-ui";
import { avatarColor, firstChar } from "../api";

interface AvatarProps {
  name: string;
  src?: string | null;
  size?: 24 | 28 | 40 | 48;
}

export function Avatar({ name, src, size = 40 }: AvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [src]);

  const effectiveSrc = src && !imgFailed ? src : undefined;

  return (
    <TguiAvatar
      size={size}
      src={effectiveSrc}
      acronym={firstChar(name || "?")}
      alt={name}
      style={
        effectiveSrc
          ? undefined
          : {
              backgroundColor: avatarColor(name || "?"),
              color: "#FFFFFF",
            }
      }
      onError={() => setImgFailed(true)}
    />
  );
}
