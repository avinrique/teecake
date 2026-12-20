import React, { useEffect, useState } from 'react';
import { Camera } from 'lucide-react';

interface DishImageProps {
  src?: string;
  alt: string;
  className?: string;
  style?: React.CSSProperties;
  loading?: 'lazy' | 'eager';
  onClick?: () => void;
  /** Extra classes for the placeholder only, e.g. to keep it clear of an overlay. */
  placeholderClassName?: string;
  /** Icon-only placeholder for small thumbnails. */
  compact?: boolean;
}

/** A dish photo that shows a tidy placeholder when the photo is absent or fails to load. */
export const DishImage: React.FC<DishImageProps> = ({ src, alt, className = '', style, loading, onClick, compact, placeholderClassName = '' }) => {
  const [attempt, setAttempt] = useState(0);
  useEffect(() => setAttempt(0), [src]);

  if (!src || attempt > 1) {
    return (
      <div
        role="img"
        aria-label={`${alt} (photo coming soon)`}
        onClick={onClick}
        style={style}
        className={`${className} ${placeholderClassName} ${compact ? '' : 'min-w-[14rem] min-h-[10rem]'} bg-[#fbf0f3] flex flex-col items-center justify-center gap-1 text-center`}
      >
        <Camera className={compact ? 'w-4 h-4 text-[#9e4c5b]/60' : 'w-8 h-8 text-[#9e4c5b]/60'} />
        {!compact && <span className="text-xs font-bold text-[#5c2430]">Photo coming soon</span>}
      </div>
    );
  }

  return (
    <img
      src={attempt === 1 && src.startsWith('/uploads/') ? `${src}?retry=1` : src}
      alt={alt}
      loading={loading}
      referrerPolicy="no-referrer"
      onError={() => setAttempt((n) => (src.startsWith('/uploads/') ? n + 1 : 2))}
      onClick={onClick}
      style={style}
      className={className}
    />
  );
};
