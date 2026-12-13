import { compressToUTF16 } from 'lz-string'

self.onmessage = ({ data: { json, ...job } }) => {
  self.postMessage({ ...job, data: compressToUTF16(json) })
}
