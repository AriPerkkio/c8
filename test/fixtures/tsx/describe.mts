export interface Options {
  verbose?: boolean
}

export function describe (value: number, options: Options = {}): string {
  if (options.verbose) {
    return `the value is ${value}`
  }
  return value > 0 ? 'positive' : 'negative'
}

export function unused (): void {
  console.info('never called')
}
