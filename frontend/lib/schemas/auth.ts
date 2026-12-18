import { z } from "zod";
import { apiContracts } from "@/lib/api-contracts";

const registerContract = apiContracts.register;
const loginContract = apiContracts.login;
export const PASSWORD_MIN_LENGTH = registerContract.password.minLength;

function contractEmailSchema(format: string, message: string) {
  if (format !== "email") {
    throw new Error(`Unsupported email format: ${format}`);
  }
  return z.string().email({ message });
}

/**
 * Mirrors backend/src/auth/dto/register-auth.dto.ts
 * (class-validator: @IsEmail, @IsNotEmpty, @MinLength(apiContracts...), @Matches(...)).
 * Update this file when the backend DTO or api-contracts.json changes.
 */
export const passwordPolicy = z
  .string()
  .min(1, { message: "errors.password.required" })
  .min(PASSWORD_MIN_LENGTH, {
    message: "auth.register.errors.passwordMin",
  })
  .regex(/[A-Z]/, { message: "auth.register.errors.passwordUppercase" })
  .regex(/[a-z]/, { message: "auth.register.errors.passwordLowercase" })
  .regex(/[0-9]/, { message: "auth.register.errors.passwordNumber" })
  .regex(/[^A-Za-z0-9]/, {
    message: "auth.register.errors.passwordSpecial",
  });

/** Hints shown under a new-password field, keyed by the policy message. */
export const PASSWORD_REQUIREMENTS = [
  { id: "length", message: "auth.register.errors.passwordMin" },
  { id: "uppercase", message: "auth.register.errors.passwordUppercase" },
  { id: "lowercase", message: "auth.register.errors.passwordLowercase" },
  { id: "number", message: "auth.register.errors.passwordNumber" },
  { id: "special", message: "auth.register.errors.passwordSpecial" },
] as const;

export function getFailedPasswordRequirements(password: string): Set<string> {
  const result = passwordPolicy.safeParse(password);
  return new Set(
    result.success ? [] : result.error.issues.map((issue) => issue.message),
  );
}

export const registerSchema = z.object({
  email: contractEmailSchema(
    registerContract.email.format,
    "errors.email.invalid",
  ),
  password: passwordPolicy,
  fullName: z.string().min(registerContract.fullName.minLength, {
    message: "errors.fullName.required",
  }),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: contractEmailSchema(
    loginContract.email.format,
    "errors.email.invalid",
  ),
  password: z.string().min(loginContract.password.minLength, {
    message: "errors.password.required",
  }),
});
export type LoginInput = z.infer<typeof loginSchema>;
