import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { hashPassword, encryptMfaSecret } from "../src/shared/lib/security";
import { PERMISSIONS, SYSTEM_ROLES } from "../src/shared/permissions";
import { adminPasswordSchema } from "../src/modules/users/schemas";

// Seed: permissões, papéis, prestadores, administrador e organização inicial.
const prisma = new PrismaClient();

async function main(): Promise<void> {
  for (const perm of PERMISSIONS) {
    await prisma.permission.upsert({
      where: { code: perm.code },
      update: { domain: perm.domain, description: perm.description },
      create: { code: perm.code, domain: perm.domain, description: perm.description },
    });
  }

  const systemRoles = new Map<string, string>();
  for (const [roleName, permCodes] of Object.entries(SYSTEM_ROLES)) {
    const existingRole = await prisma.role.findFirst({
      where: { name: roleName, organizationId: null, isSystem: true },
      select: { id: true },
    });
    const role = existingRole ?? await prisma.role.create({
      data: { name: roleName, isSystem: true, organizationId: null },
      select: { id: true },
    });
    systemRoles.set(roleName, role.id);

    // Sincroniza permissões: não conservar privilégios removidos do catálogo.
    await prisma.rolePermission.deleteMany({
      where: {
        roleId: role.id,
        permission: { is: { code: { notIn: permCodes } } },
      },
    });

    for (const code of permCodes) {
      const perm = await prisma.permission.findUnique({ where: { code } });
      if (!perm) throw new Error(`Permissão não encontrada no seed: ${code}`);
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId: perm.id } },
        update: {},
        create: { roleId: role.id, permissionId: perm.id },
      });
    }
  }

  await prisma.paymentProvider.upsert({
    where: { code: "cash" },
    update: {},
    create: { code: "cash", name: "Dinheiro (bilheteira física)", country: "GLOBAL", isActive: true },
  });

  const isProduction = process.env.NODE_ENV === "production";
  const sandboxSecret = process.env.SANDBOX_WEBHOOK_SECRET;
  if (!isProduction && (!sandboxSecret || sandboxSecret.length < 32)) {
    throw new Error("Defina SANDBOX_WEBHOOK_SECRET com pelo menos 32 caracteres no ambiente de desenvolvimento.");
  }
  const sandboxConfig = sandboxSecret ? { webhookSecret: sandboxSecret } : {};
  await prisma.paymentProvider.upsert({
    where: { code: "sandbox" },
    update: {
      isActive: !isProduction,
      adapterConfig: sandboxConfig,
    },
    create: {
      code: "sandbox",
      name: "Sandbox (desenvolvimento)",
      country: "GLOBAL",
      isActive: !isProduction,
      adapterConfig: sandboxConfig,
    },
  });

  // A1: o seed SÓ cria o administrador; nunca promove uma conta
  // pré-existente. O registo público não verifica email, por isso
  // promover quem já tivesse ADMIN_EMAIL entregaria a plataforma
  // a quem se registasse primeiro com esse email (password/MFA dele).
  const adminEmail = (process.env.ADMIN_EMAIL ?? "admin@binf.local").trim().toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD;
  const adminSecret = process.env.ADMIN_MFA_SECRET;
  const existingAdmin = await prisma.user.findUnique({
    where: { email: adminEmail },
    select: { id: true, platformRole: true, mfaEnabled: true },
  });

  let admin: { id: string };
  if (existingAdmin) {
    // Só é aceite o administrador já criado por um seed anterior
    // (PLATFORM_ADMIN com MFA ativo). Qualquer outra conta com
    // este email — utilizador comum ou admin designado ainda sem
    // MFA — aborta o seed sem tocar em papel, password nem MFA.
    if (existingAdmin.platformRole !== "PLATFORM_ADMIN" || !existingAdmin.mfaEnabled) {
      throw new Error(
        `Seed abortado: já existe uma conta com ADMIN_EMAIL (${adminEmail}) que não é o administrador criado pelo seed ` +
        `(platformRole=${existingAdmin.platformRole}, mfaEnabled=${existingAdmin.mfaEnabled}). ` +
        "O seed nunca promove contas pré-existentes. Verifique manualmente quem é o dono dessa conta: " +
        "apague/renomeie essa conta ou defina outro ADMIN_EMAIL, e volte a correr o seed."
      );
    }
    admin = { id: existingAdmin.id };
    console.log(`Administrador da plataforma já existia e foi preservado sem alterações: ${adminEmail}`);
  } else {
    if (
      !adminPassword ||
      !adminPasswordSchema.safeParse(adminPassword).success ||
      !adminSecret ||
      adminSecret.length < 16 ||
      !/^[0-9a-fA-F]{64}$/.test(process.env.MFA_ENCRYPTION_KEY ?? "")
    ) {
      throw new Error("Para criar o administrador, defina ADMIN_PASSWORD (mínimo 9 caracteres, com maiúscula, minúscula, número e símbolo), ADMIN_MFA_SECRET e MFA_ENCRYPTION_KEY (64 caracteres hexadecimais) no ambiente. Não use credenciais predefinidas nem partilhe esses segredos.");
    }
    // create (nunca upsert/update): se uma conta com este email
    // aparecer entre a leitura e a criação, o unique de email
    // faz a criação falhar em vez de promover essa conta.
    admin = await prisma.user.create({
      data: {
        fullName: "Administrador da Plataforma",
        platformRole: "PLATFORM_ADMIN",
        email: adminEmail,
        passwordHash: await hashPassword(adminPassword),
        mfaEnabled: true,
        mfaSecret: encryptMfaSecret(adminSecret),
        status: "ACTIVE",
      },
      select: { id: true },
    });
  }

  // Organização operacional inicial. O acesso administrativo à plataforma
  // é concedido separadamente por platformRole e continua protegido por MFA.
  const organization = await prisma.organization.upsert({
    where: { slug: "binf-eventos" },
    update: {},
    create: {
      name: "BINF EVENTOS",
      slug: "binf-eventos",
      country: "GW",
      currency: "XOF",
      status: "ACTIVE",
    },
    select: { id: true },
  });

  // O administrador da plataforma não recebe associação automática de organizador.
  await prisma.orgMembership.deleteMany({
    where: { organizationId: organization.id, userId: admin.id },
  });

  console.log(`Seed concluído. Administrador da plataforma: ${adminEmail}`);
  console.log("MFA existente preservado; nenhum segredo MFA é apresentado na consola.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
