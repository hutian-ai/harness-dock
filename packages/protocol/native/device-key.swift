import Foundation
import CryptoKit

// dataRepresentation is a device-bound Secure Enclave handle, never a scalar.
struct Input: Decodable {
    let handle: String?
    let message: String?
}

do {
    let input = try JSONDecoder().decode(Input.self, from: FileHandle.standardInput.readDataToEndOfFile())
    guard SecureEnclave.isAvailable else { exit(1) }
    if let handle = input.handle, let message = input.message,
       let reference = Data(base64Encoded: handle), let payload = Data(base64Encoded: message) {
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: reference)
        print(try key.signature(for: payload).rawRepresentation.base64EncodedString())
    } else if input.handle == nil && input.message == nil {
        let key = try SecureEnclave.P256.Signing.PrivateKey()
        print(key.dataRepresentation.base64EncodedString())
        print(key.publicKey.x963Representation.base64EncodedString())
    } else { exit(1) }
} catch { exit(1) }
