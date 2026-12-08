import type { CSSProperties, ReactNode } from 'react';
import { useReveal } from '../lib/useReveal';

type RevealProps = {
  children: ReactNode;
  delay?: number;
  className?: string;
};

export function Reveal({ children, delay = 0, className = '' }: RevealProps) {
  const { ref, shown } = useReveal<HTMLDivElement>();
  const style = delay
    ? ({ '--delay': `${delay}ms` } as CSSProperties)
    : undefined;

  return (
    <div
      ref={ref}
      className={`reveal${shown ? ' is-in' : ''}${className ? ` ${className}` : ''}`}
      style={style}
    >
      {children}
    </div>
  );
}
