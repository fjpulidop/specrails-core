import { describe, expect, it } from 'vitest'
import { iosSimulatorDestinationFallback, parseIosSimulators, pickIosSimulator } from './pipeline-state.js'

// Shape of `xcrun simctl list devices available -j` (Xcode 26).
const simctl = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [{ name: 'iPhone 16', udid: 'OLD-16', state: 'Shutdown', isAvailable: true }],
    'com.apple.CoreSimulator.SimRuntime.iOS-26-4': [
      { name: 'iPhone 17 Pro', udid: 'P17', state: 'Shutdown', isAvailable: true },
      { name: 'iPhone 17', udid: 'I17', state: 'Booted', isAvailable: true },
      { name: 'iPad Air 11-inch (M3)', udid: 'PAD', state: 'Shutdown', isAvailable: true },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-26-0': [{ name: 'Apple Watch', udid: 'W', state: 'Shutdown', isAvailable: true }],
  },
})
const only17 = parseIosSimulators(simctl).filter(device => device.runtime === 'iOS 26.4')

describe('iOS simulator destinations', () => {
  it('reads iOS simulators newest runtime first, ignoring other platforms', () => {
    expect(parseIosSimulators(simctl).map(device => `${device.name}|${device.runtime}|${device.booted}`)).toEqual([
      'iPhone 17 Pro|iOS 26.4|false', 'iPhone 17|iOS 26.4|true', 'iPad Air 11-inch (M3)|iOS 26.4|false', 'iPhone 16|iOS 18.2|false',
    ])
    expect(parseIosSimulators('not json')).toEqual([])
  })

  it('picks a booted simulator of the kind asked, else the newest runtime first', () => {
    expect(pickIosSimulator(only17)?.name).toBe('iPhone 17')
    expect(pickIosSimulator(only17, 'iPad')?.name).toBe('iPad Air 11-inch (M3)')
    expect(pickIosSimulator(only17.map(device => ({ ...device, booted: false })))?.name).toBe('iPhone 17 Pro')
  })

  it('points a missing simulator at an installed one, also inside sh -c, and says so', () => {
    const shell = iosSimulatorDestinationFallback('sh', ['-c', "xcodegen generate && xcodebuild test -project Calc.xcodeproj -scheme Calc -destination 'platform=iOS Simulator,name=iPhone 16'"], only17)
    expect(shell?.args[1]).toBe("xcodegen generate && xcodebuild test -project Calc.xcodeproj -scheme Calc -destination 'platform=iOS Simulator,name=iPhone 17'")
    expect(shell?.note).toContain('iPhone 16 → iPhone 17 (iOS 26.4, booted)')
    const direct = iosSimulatorDestinationFallback('xcodebuild', ['test', '-destination', 'platform=iOS Simulator,OS=18.2,name=iPhone 16'], only17)
    expect(direct?.args).toEqual(['test', '-destination', 'platform=iOS Simulator,name=iPhone 17'])
    expect(iosSimulatorDestinationFallback('xcodebuild', ['test', '-destination', 'platform=iOS Simulator,name=iPad Pro 13-inch'], only17)?.args[2]).toBe('platform=iOS Simulator,name=iPad Air 11-inch (M3)')
    expect(iosSimulatorDestinationFallback('xcodebuild', ['test', '-destination', 'platform=iOS Simulator,id=GONE'], only17)?.args[2]).toBe('platform=iOS Simulator,name=iPhone 17')
  })

  it('leaves resolvable destinations, other commands and hosts without simulators alone', () => {
    const all = parseIosSimulators(simctl)
    expect(iosSimulatorDestinationFallback('xcodebuild', ['test', '-destination', 'platform=iOS Simulator,name=iPhone 17 Pro'], all)).toBeNull()
    expect(iosSimulatorDestinationFallback('xcodebuild', ['test', '-destination', 'platform=iOS Simulator,OS=18.2,name=iPhone 16'], all)).toBeNull()
    expect(iosSimulatorDestinationFallback('xcodebuild', ['test', '-destination', 'platform=iOS Simulator,id=P17'], all)).toBeNull()
    expect(iosSimulatorDestinationFallback('xcodebuild', ['test', '-destination', 'generic/platform=iOS'], all)).toBeNull()
    expect(iosSimulatorDestinationFallback('npm', ['test'], all)).toBeNull()
    expect(iosSimulatorDestinationFallback('xcodebuild', ['test', '-destination', 'platform=iOS Simulator,name=iPhone 16'], [])).toBeNull()
  })
})
