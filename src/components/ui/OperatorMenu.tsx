import { GlassMenu, GlassMenuContent, GlassMenuItem, GlassMenuTrigger } from '../liquid-glass/glass-menu'
import Icon from './Icon'
import { useT } from '../../lib/i18n'

export interface BalanceOperator { id: string; name: string; url: string }

interface OperatorMenuProps {
  operators: BalanceOperator[]
  loaded: boolean
  /** Called when the menu opens — load the list lazily here. */
  onOpen: () => void
  onPick: (url: string) => void
  /** The empty-state sentence when the catalog has no operators. */
  emptyLabel: string
  className?: string
}

/** "Operator" quick-fill: a glass button that grows into a menu of balance-check operators. */
export default function OperatorMenu({ operators, loaded, onOpen, onPick, emptyLabel, className = '' }: OperatorMenuProps) {
  const { t } = useT()
  return (
    <GlassMenu onOpenChange={(o: boolean) => { if (o) onOpen() }}>
      <GlassMenuTrigger className={`shrink-0 gap-1.5 px-4 text-[13px] ${className}`}>
        <Icon name="link" size={16} />
        <span>{t('form.operator')}</span>
      </GlassMenuTrigger>
      <GlassMenuContent align="end" className="min-w-64 max-h-72 overflow-y-auto">
        {!loaded ? (
          <GlassMenuItem disabled>{t('app.loading')}</GlassMenuItem>
        ) : operators.length === 0 ? (
          <GlassMenuItem disabled>{emptyLabel}</GlassMenuItem>
        ) : (
          operators.map(op => (
            <GlassMenuItem key={op.id} onSelect={() => onPick(op.url)}>
              <span className="font-medium">{op.name}</span>
              <span className="ms-auto max-w-[130px] truncate text-xs opacity-60" dir="ltr">{op.url}</span>
            </GlassMenuItem>
          ))
        )}
      </GlassMenuContent>
    </GlassMenu>
  )
}
