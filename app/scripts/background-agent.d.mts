export const LABEL: string
export function makePlist(executable: string): string
export function atomicPlist(file: string, content: string | Buffer): void
export function installPrepared(options: { plist: string; content: string; domain: string; service: string; active: boolean; run: (args: string[]) => void; inspect: () => { loaded: boolean; pid?: number; start?: string }; wait: (pid?: number, start?: string) => Promise<void> }): Promise<void>
export function waitForStopped(service: string, pid?: number, start?: string, timeoutMs?: number, inspect?: (service: string) => { loaded: boolean }): Promise<void>
