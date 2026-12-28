import { COHESION } from '../components/liquid-glass/engine'

/**
 * App-wide settings of the glass engine, imported once from App.tsx.
 *
 * Cohesion melts buttons that come near each other into one body. The engine measures it by screen
 * position only, so a button in a sheet also melted into one hidden UNDER the sheet (the nav's "+",
 * a footer button of the form below), which cut a notch into it. With sheets stacked over pages all
 * over this app that cannot be avoided per screen, so the effect is off.
 */
COHESION.on = false
