import { useT } from '../../lib/i18n'
import Icon from '../ui/Icon'
import Button from '../ui/Button'

// A failed fetch must not masquerade as "no listings" — render a retry instead
function ErrorRetry({ onRetry }: { onRetry: () => void }) {
  const { t } = useT()
  return (
    <div className="text-center py-12 space-y-3">
      <Icon name="wifi_off" size={40} color="var(--c-border)" />
      <p className="font-medium text-text2">{t('market.load.error')}</p>
      <Button variant="secondary" onClick={onRetry}>
        {t('app.retry')}
      </Button>
    </div>
  )
}

export default ErrorRetry
