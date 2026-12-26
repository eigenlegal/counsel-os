import React from 'react';
import * as SwitchPrimitive from '@radix-ui/react-switch';
import * as CollapsiblePrimitive from '@radix-ui/react-collapsible';
import * as SeparatorPrimitive from '@radix-ui/react-separator';
import { ChevronDown } from 'lucide-react';

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'forest' | 'danger';
  size?: 'sm' | 'md' | 'lg';
}

export function Button({
  variant = 'secondary',
  size = 'md',
  className,
  type = 'button',
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx('ui-btn', `ui-btn-${variant}`, `ui-btn-${size}`, className)}
      {...props}
    />
  );
}

export interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: 'default' | 'subtle' | 'forest' | 'warm' | 'danger';
  interactive?: boolean;
  selected?: boolean;
}

/**
 * Clean editorial card with a full-perimeter hair-thin border and subtle elevation.
 * Deliberately avoids colored left-border accents.
 */
export function Card({
  tone = 'default',
  interactive = false,
  selected = false,
  className,
  ...props
}: CardProps) {
  return (
    <div
      className={cx(
        'ui-card',
        tone !== 'default' && `ui-card-${tone}`,
        interactive && 'ui-card-interactive',
        selected && 'ui-card-selected',
        className,
      )}
      {...props}
    />
  );
}

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: 'neutral' | 'local' | 'enterprise' | 'warning' | 'danger';
  dot?: boolean;
}

export function Badge({ tone = 'neutral', dot = false, className, children, ...props }: BadgeProps) {
  return (
    <span className={cx('ui-badge', `ui-badge-${tone}`, className)} {...props}>
      {dot && <span className="ui-badge-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function Switch({
  checked,
  onCheckedChange,
  disabled,
  id,
  'aria-label': ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
}) {
  return (
    <SwitchPrimitive.Root
      id={id}
      className="ui-switch"
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
    >
      <SwitchPrimitive.Thumb className="ui-switch-thumb" />
    </SwitchPrimitive.Root>
  );
}

export function Disclosure({
  title,
  subtitle,
  defaultOpen = false,
  children,
}: {
  title: string;
  subtitle?: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(defaultOpen);
  return (
    <CollapsiblePrimitive.Root open={open} onOpenChange={setOpen} className="ui-disclosure">
      <CollapsiblePrimitive.Trigger asChild>
        <button type="button" className="ui-disclosure-trigger">
          <div className="ui-disclosure-text">
            <span className="ui-disclosure-title">{title}</span>
            {subtitle && <span className="ui-disclosure-subtitle">{subtitle}</span>}
          </div>
          <ChevronDown
            size={16}
            className={cx('ui-disclosure-chevron', open && 'ui-disclosure-chevron-open')}
            aria-hidden="true"
          />
        </button>
      </CollapsiblePrimitive.Trigger>
      <CollapsiblePrimitive.Content className="ui-disclosure-content">
        {children}
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}

export function Separator({ className }: { className?: string }) {
  return <SeparatorPrimitive.Root className={cx('ui-separator', className)} decorative />;
}
