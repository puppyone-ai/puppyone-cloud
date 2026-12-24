'use client';

import React from 'react';
import { Terminal } from 'lucide-react';
import { providerMark } from '@/lib/providerMarks';

type MarkProps = {
  brand: string;
  dark?: boolean;
  size: number;
  variant: 'navigation' | 'launcher' | 'brand';
  compact?: boolean;
  lit?: boolean;
  color?: string;
};

function markScale(mark: NonNullable<ReturnType<typeof providerMark>>, variant: MarkProps['variant'], compact: boolean) {
  if (variant === 'launcher') return compact ? mark.launcher.compactScale : mark.launcher.scale;
  return variant === 'navigation' ? mark.navigation.scale : 1;
}

export function ProviderLogo({
  brand, dark = false, size, variant, compact = false, lit = false, color = 'currentColor',
}: MarkProps) {
  const mark = providerMark(brand);
  if (!mark) return <Terminal aria-hidden="true" size={size} />;
  const launcher = mark.launcher;
  const launch = variant === 'launcher';
  const src = mark[variant][dark ? 'dark' : 'light'];
  const pixels = size * markScale(mark, variant, compact);
  const masked = variant === 'navigation' || (launch && launcher.template);
  const mask = `url("${src}")`;
  const style = launch ? {
    borderRadius: launcher.radius ?? (compact ? 3 : 4),
    opacity: lit ? 1 : launcher.opacity ?? (compact ? 0.78 : 0.72),
    backgroundColor: launcher.backing ?? undefined,
  } : {};

  return (
    <span className={launch ? 'ade-agent-launcher' : 'ade-agent-slot'}
      style={{ width: size, height: size, ...style }} aria-hidden="true">
      {masked ? (
        <span className="ade-agent-mask" style={{
          width: pixels, height: pixels, backgroundColor: color, WebkitMaskImage: mask, maskImage: mask,
        }} />
      ) : (
        <img src={src} alt="" draggable={false} width={pixels} height={pixels}
          className="ade-agent-picture" style={{ width: pixels, height: pixels }} />
      )}
    </span>
  );
}

export function AgentTileGlyph(props: Pick<MarkProps, 'brand' | 'dark' | 'size'>) {
  return <ProviderLogo {...props} variant="navigation" color="var(--po-text-muted)" />;
}

export function AgentMonoMark({ brand, size = 14 }: { brand: string; size?: number }) {
  return <ProviderLogo brand={brand} variant="navigation" size={size} />;
}

export function AgentLauncherIcon(props: Pick<MarkProps, 'brand' | 'dark' | 'compact' | 'lit'>) {
  return <ProviderLogo {...props} variant="launcher" size={props.compact ? 14 : 18} />;
}
