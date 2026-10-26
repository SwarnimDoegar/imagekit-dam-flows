import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms'
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { config } from './config'
import type { EncryptedEnvelope } from './run-types'

const awsOptions = () => ({
  endpoint: config.awsEndpoint(),
  region: config.awsRegion(),
  credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test', secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test' },
})

let kms: KMSClient | undefined
let s3: S3Client | undefined

const kmsClient = () => (kms ??= new KMSClient(awsOptions()))
const s3Client = () => (s3 ??= new S3Client({ ...awsOptions(), forcePathStyle: true }))

export type EncryptionContext = { accountId: string; connectionId: string }

export async function encryptSecret(value: Record<string, unknown>, context: EncryptionContext): Promise<EncryptedEnvelope> {
  const dataKey = await kmsClient().send(
    new GenerateDataKeyCommand({ KeyId: config.kmsKeyId(), KeySpec: 'AES_256', EncryptionContext: context }),
  )
  if (!dataKey.Plaintext || !dataKey.CiphertextBlob) {
    throw new Error('KMS did not return a data key')
  }
  const key = Buffer.from(dataKey.Plaintext)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  key.fill(0)
  return {
    encryptedDataKey: Buffer.from(dataKey.CiphertextBlob).toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

export async function decryptSecret(envelope: EncryptedEnvelope, context: EncryptionContext): Promise<Record<string, unknown>> {
  const dataKey = await kmsClient().send(
    new DecryptCommand({ CiphertextBlob: Buffer.from(envelope.encryptedDataKey, 'base64'), EncryptionContext: context }),
  )
  if (!dataKey.Plaintext) {
    throw new Error('KMS did not return the plaintext data key')
  }
  const key = Buffer.from(dataKey.Plaintext)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'))
  const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()])
  key.fill(0)
  return JSON.parse(plaintext.toString('utf8'))
}

export async function putFile(key: string, body: Buffer | string, contentType?: string): Promise<string> {
  await s3Client().send(new PutObjectCommand({ Bucket: config.filesBucket(), Key: key, Body: body, ContentType: contentType }))
  return `s3://${config.filesBucket()}/${key}`
}

export async function getFile(key: string): Promise<{ body: Buffer; contentType?: string }> {
  const result = await s3Client().send(new GetObjectCommand({ Bucket: config.filesBucket(), Key: key }))
  const body = Buffer.from(await result.Body!.transformToByteArray())
  return { body, contentType: result.ContentType }
}
