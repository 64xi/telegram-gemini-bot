import { useEffect, useState } from "react";
import { avatarColor, firstChar } from "../api";

interface AvatarProps {
  name: string;
  src?: string | null;
  size?: "md" | "sm";
}

export function Avatar({ name, src, size = "md" }: AvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [src]);

  return (
    <span
      className={size === "sm" ? "user-avatar sm" : "user-avatar"}
      style={{ background: avatarColor(name || "?") }}
    >
      {firstChar(name || "?")}
      {src && !imgFailed && (
        <img
          src={src}
          alt=""
          loading="lazy"
          onError={() => setImgFailed(true)}
        />
      )}
    </span>
  );
}
