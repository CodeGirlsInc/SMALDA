import { z } from "zod";
import { passwordPolicy } from "@/lib/schemas/auth";

export const passwordSchema = passwordPolicy;

export const registerSchema = z
  .object({
    fullName: z
      .string()
      .min(2, "auth.register.errors.fullNameMin"),

    email: z
      .string()
      .email("auth.register.errors.emailInvalid"),

    password: passwordSchema,

    confirmPassword: z
      .string()
      .min(1, "auth.register.errors.confirmRequired"),
  })
  .refine(
    data => data.password === data.confirmPassword,
    {
      path: ["confirmPassword"],
      message: "auth.register.errors.passwordMismatch",
    }
  );

export type RegisterFormValues =
  z.infer<typeof registerSchema>;
