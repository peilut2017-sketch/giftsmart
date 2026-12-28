import { RangeSlider } from '../liquid-glass/controls/RangeSlider'
import { useTheme } from '../../contexts/ThemeContext'
import { BRAND_COLOR } from './Switch'

interface SliderProps {
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  /** Accessible name (kept for screen readers; the row around it carries the visible label). */
  ariaLabel: string
  className?: string
}

/** Liquid Glass range slider in the brand colour. LTR inside so the thumb moves the way the numbers grow. */
export default function Slider({ value, onChange, min = 0, max = 100, step = 1, ariaLabel, className = '' }: SliderProps) {
  const { theme } = useTheme()
  return (
    <div className={`min-w-0 [&_label]:sr-only ${className}`} dir="ltr">
      <RangeSlider
        label={ariaLabel}
        value={value}
        min={min}
        max={max}
        step={step}
        size="md"
        showValue={false}
        color={BRAND_COLOR[theme]}
        theme={theme}
        onChange={onChange}
      />
    </div>
  )
}
