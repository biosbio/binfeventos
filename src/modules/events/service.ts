import type { EventStatus } from "@prisma/client";
import { prisma } from "@/shared/lib/prisma";
import {
  AppError,
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/shared/errors";
import { writeAudit, sanitizeForAudit } from "@/shared/audit";
import { type AuthContext } from "@/shared/auth";
import { canTransition, transitionLabel } from "./state-machine";
import type {
  CreateEventInput,
  CreateOrganizerEventInput,
  CreatePlatformEventInput,
  SessionInput,
  UpdateEventInput,
  VenueInput,
} from "./schemas";

// ============================================================
// Módulo events — lógica de negócio.
// Regras:
// - Isolamento multiempresa: TODO o acesso passa por
//   `scopedEvent()` que exige organizationId do contexto.
// - Transições de estado validadas pela máquina (state-machine.ts).
// - Cancelar/postergar NÃO apaga obrigações financeiras (Partes 13+).
// - Toda alteração de estado gera AuditLog.
// ============================================================

/** Busca evento FORÇANDO o escopo da organização (SEC-02 ABAC). */
async function scopedEvent(ctx: AuthContext, eventId: string) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: { sessions: true, organization: { select: { status: true } } },
  });
  // Administrador da plataforma pode aprovar publicação globalmente.
  // Todos os restantes continuam estritamente limitados à organização da sessão.
  const isPrimaryOrganizer = Boolean(event && ctx.userId === event.responsibleUserId);
  const isApprovedCoOrganizer = Boolean(
    event &&
      ctx.organizationId === event.organizationId &&
      await prisma.eventStaffMembership.findFirst({
        where: { eventId: event.id, userId: ctx.userId, role: "ORGANIZER", approvedAt: { not: null } },
        select: { id: true },
      }),
  );
  const isOrgAdmin =
    Boolean(event) &&
    ctx.organizationId === event!.organizationId &&
    ctx.permissions.has("org:manage");
  if (
    !event ||
    (ctx.platformRole !== "PLATFORM_ADMIN" &&
      (!ctx.organizationId ||
        event.organizationId !== ctx.organizationId ||
        event.organization.status !== "ACTIVE" ||
        (!isPrimaryOrganizer && !isApprovedCoOrganizer && !isOrgAdmin)))
  ) {
    throw new NotFoundError("Evento"); // neutro: não revela existência em outra org
  }
  return event;
}

/** Criar evento (começa sempre em DRAFT). */
export async function createEvent(ctx: AuthContext, input: CreateOrganizerEventInput) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  return createEventForOrganization(ctx, ctx.organizationId, input);
}

async function uniqueEventSlug(organizationId: string, input: CreateEventInput): Promise<string> {
  const baseSlug = (input.slug || input.name)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "") || "evento";
  let slug = baseSlug;
  for (let suffix = 2; await prisma.event.findFirst({
    where: { organizationId, slug },
    select: { id: true },
  }); suffix += 1) {
    const suffixText = `-${suffix}`;
    slug = `${baseSlug.slice(0, 80 - suffixText.length).replace(/-+$/g, "")}${suffixText}`;
  }
  return slug;
}

async function createEventForOrganization(
  ctx: AuthContext,
  organizationId: string,
  input: CreateOrganizerEventInput,
) {
  const slug = await uniqueEventSlug(organizationId, input);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  if (input.startsAt.getTime() < today.getTime()) {
    throw new BusinessRuleError("A data do evento não pode estar no passado.");
  }
  if (input.endsAt <= input.startsAt) {
    throw new BusinessRuleError("O fim do evento deve ser posterior ao início.");
  }

  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { currency: true },
  });
  if (!organization) throw new NotFoundError("Organização");

  const event = await prisma.$transaction(async (tx) => {
    const createdEvent = await tx.event.create({
      data: {
        organizationId,
        name: input.name,
        slug,
        description: input.description ?? null,
        category: input.category,
        coverImageUrl: input.coverImageUrl ?? null,
        entryRules: input.entryRules ?? null,
        terms: input.terms ?? null,
        responsibleUserId: ctx.userId,
        additionalOrganizerLimit: input.additionalOrganizerLimit,
        status: "DRAFT",
        sessions: {
          create: {
            startsAt: input.startsAt,
            endsAt: input.endsAt,
            venue: {
              create: {
                organizationId,
                name: input.venue.name,
                address: input.venue.address ?? null,
                city: input.venue.city,
                country: input.venue.country,
              },
            },
          },
        },
      },
      select: {
        id: true,
        slug: true,
        status: true,
        sessions: { select: { id: true, venueId: true } },
      },
    });
    const ticketType = await tx.ticketType.create({
      data: {
        eventId: createdEvent.id,
        organizationId,
        name: "Bilhete normal",
        category: "NORMAL",
        basePriceCents: input.normalTicket.basePriceCents,
        currency: organization.currency,
        requiresIdentity: true,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    const batch = await tx.ticketBatch.create({
      data: {
        ticketTypeId: ticketType.id,
        name: "Venda contínua",
        quantity: input.normalTicket.quantity,
        maxPerBuyer: input.normalTicket.maxPerBuyer,
        status: "OPEN",
      },
      select: { id: true },
    });
    await tx.ticketInventory.createMany({
      data: createdEvent.sessions.map((session) => ({
        sessionId: session.id,
        ticketTypeId: ticketType.id,
        batchId: batch.id,
        totalQuantity: input.normalTicket.quantity,
      })),
    });

    return createdEvent;
  });

  await writeAudit({
    organizationId,
    actorUserId: ctx.userId,
    action: "event.created",
    after: sanitizeForAudit({ ...input, slug }),
  });

  return event;
}

/** Criar evento e primeira sessão na organização central BINF EVENTOS. */
export async function createPlatformEvent(
  ctx: AuthContext,
  input: CreatePlatformEventInput,
) {
  if (ctx.platformRole !== "PLATFORM_ADMIN") throw new ForbiddenError("admin:platform");

  const organization = await prisma.organization.findUnique({
    where: { slug: "binf-eventos" },
    select: { id: true, currency: true },
  });
  if (!organization) throw new NotFoundError("Organização central");

  const slug = await uniqueEventSlug(organization.id, input);

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  if (input.startsAt.getTime() < today.getTime()) {
    throw new BusinessRuleError("A data do evento não pode estar no passado.");
  }
  if (input.endsAt <= input.startsAt) {
    throw new BusinessRuleError("O fim do evento deve ser posterior ao início.");
  }

  const event = await prisma.$transaction(async (tx) => {
    const createdEvent = await tx.event.create({
      data: {
        organizationId: organization.id,
        name: input.name,
        slug,
        description: input.description ?? null,
        category: input.category,
        coverImageUrl: input.coverImageUrl ?? null,
        entryRules: input.entryRules ?? null,
        terms: input.terms ?? null,
        responsibleUserId: ctx.userId,
        additionalOrganizerLimit: input.additionalOrganizerLimit,
        status: "DRAFT",
        sessions: {
          create: {
            startsAt: input.startsAt,
            endsAt: input.endsAt,
            venue: {
              create: {
                organizationId: organization.id,
                name: input.venue.name,
                address: input.venue.address ?? null,
                city: input.venue.city,
                country: input.venue.country,
              },
            },
          },
        },
      },
      select: {
        id: true,
        slug: true,
        status: true,
        sessions: { select: { id: true, venueId: true } },
      },
    });
    const ticketType = await tx.ticketType.create({
      data: {
        eventId: createdEvent.id,
        organizationId: organization.id,
        name: "Bilhete normal",
        category: "NORMAL",
        basePriceCents: input.normalTicket.basePriceCents,
        currency: organization.currency,
        requiresIdentity: true,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    const batch = await tx.ticketBatch.create({
      data: {
        ticketTypeId: ticketType.id,
        name: "Venda contínua",
        quantity: input.normalTicket.quantity,
        maxPerBuyer: input.normalTicket.maxPerBuyer,
        status: "OPEN",
      },
      select: { id: true },
    });
    await tx.ticketInventory.createMany({
      data: createdEvent.sessions.map((session) => ({
        sessionId: session.id,
        ticketTypeId: ticketType.id,
        batchId: batch.id,
        totalQuantity: input.normalTicket.quantity,
      })),
    });

    return createdEvent;
  });

  await writeAudit({
    organizationId: organization.id,
    actorUserId: ctx.userId,
    action: "event.created",
    after: sanitizeForAudit({ ...input, slug }),
  });

  return event;
}

/** Atualizar dados do evento (bloqueado em estados terminais). */
export async function updateEvent(
  ctx: AuthContext,
  eventId: string,
  input: UpdateEventInput
) {
  const event = await scopedEvent(ctx, eventId);
  if (["CANCELLED", "COMPLETED", "CLOSED"].includes(event.status)) {
    throw new BusinessRuleError("Evento em estado terminal; não pode ser editado.");
  }

  if (input.slug && input.slug !== event.slug) {
    const slugTaken = await prisma.event.findFirst({
      where: { organizationId: event.organizationId, slug: input.slug, NOT: { id: event.id } },
      select: { id: true },
    });
    if (slugTaken) throw new ConflictError("Slug já utilizado nesta organização.");
  }

  if (input.startsAt && input.startsAt.getTime() < new Date().setUTCHours(0, 0, 0, 0)) {
    throw new BusinessRuleError("A data do evento não pode estar no passado.");
  }

  await prisma.$transaction(async (tx) => {
    await tx.event.update({
      where: { id: event.id },
      data: {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.slug !== undefined && { slug: input.slug }),
        ...(input.description !== undefined && { description: input.description ?? null }),
        ...(input.category !== undefined && { category: input.category }),
        ...(input.coverImageUrl !== undefined && { coverImageUrl: input.coverImageUrl ?? null }),
        ...(input.entryRules !== undefined && { entryRules: input.entryRules ?? null }),
        ...(input.terms !== undefined && { terms: input.terms ?? null }),
      },
    });

    if ((input.startsAt && input.endsAt) || input.venue) {
      const sessions = await tx.eventSession.findMany({
        where: { eventId: event.id },
        orderBy: { startsAt: "asc" },
        include: {
          venue: true,
          _count: {
            select: {
              inventory: true,
              holds: true,
              orders: true,
              tickets: true,
              seatMaps: true,
            },
          },
        },
      });

      const primarySession = sessions[0];
      const datesChanged = Boolean(
        input.startsAt &&
        input.endsAt &&
        (sessions.length !== 1 ||
          primarySession?.startsAt.getTime() !== input.startsAt.getTime() ||
          primarySession?.endsAt.getTime() !== input.endsAt.getTime()),
      );
      const venueChanged = Boolean(
        input.venue &&
        (!primarySession?.venue ||
          primarySession.venue.name !== input.venue.name ||
          primarySession.venue.address !== (input.venue.address ?? null) ||
          primarySession.venue.city !== input.venue.city ||
          primarySession.venue.country !== input.venue.country),
      );
      if (
        (datesChanged || venueChanged) &&
        sessions.some((session) => Object.values(session._count).some((count) => count > 0))
      ) {
        throw new BusinessRuleError(
          "Não é possível alterar datas ou local depois de configurar inventário, reservas ou vendas.",
        );
      }

      if (primarySession) {
        await tx.eventSession.update({
          where: { id: primarySession.id },
          data: {
            ...(datesChanged && input.startsAt && input.endsAt && {
              startsAt: input.startsAt,
              endsAt: input.endsAt,
            }),
            ...(venueChanged && input.venue && {
              venue: {
                create: {
                  organizationId: event.organizationId,
                  name: input.venue.name,
                  address: input.venue.address ?? null,
                  city: input.venue.city,
                  country: input.venue.country,
                },
              },
            }),
          },
        });
        if (datesChanged && sessions.length > 1) {
          await tx.eventSession.deleteMany({
            where: { eventId: event.id, id: { not: primarySession.id } },
          });
        }
      } else if (input.startsAt && input.endsAt) {
        await tx.eventSession.create({
          data: {
            event: { connect: { id: event.id } },
            startsAt: input.startsAt,
            endsAt: input.endsAt,
            ...(input.venue && {
              venue: {
                create: {
                  organizationId: event.organizationId,
                  name: input.venue.name,
                  address: input.venue.address ?? null,
                  city: input.venue.city,
                  country: input.venue.country,
                },
              },
            }),
          },
        });
      } else if (input.venue) {
        throw new BusinessRuleError("Defina as datas do evento antes de indicar o local.");
      }
    }
  });

  await writeAudit({
    organizationId: event.organizationId,
    actorUserId: ctx.userId,
    action: "event.updated",
    before: sanitizeForAudit({
      name: event.name, slug: event.slug, category: event.category,
    }),
    after: sanitizeForAudit(input),
  });
}

/** Transição de estado — coração da máquina. Valida + audita. */
export async function transitionEvent(
  ctx: AuthContext,
  eventId: string,
  to: EventStatus,
  agreement?: { mode: "FIXED_PACKAGE" | "PERCENTAGE" | "TICKET_DISCOUNT"; value: number },
) {
  if (
    ctx.platformRole === "PLATFORM_ADMIN" &&
    (!ctx.panelVerifiedUntil || ctx.panelVerifiedUntil.getTime() <= Date.now())
  ) {
    throw new AppError("PANEL_STEP_UP_REQUIRED", 401, "Autenticação reforçada necessária.");
  }
  const event = await scopedEvent(ctx, eventId);
  const from = event.status;

  // Defesa em profundidade: mesmo que uma rota seja alterada por engano,
  // nenhum organizador consegue publicar diretamente um evento.
  if (to === "PUBLISHED") {
    if (ctx.platformRole !== "PLATFORM_ADMIN") {
      throw new ForbiddenError("admin-publication-approval-required");
    }
    if (!ctx.panelVerifiedUntil || ctx.panelVerifiedUntil.getTime() <= Date.now()) {
      throw new AppError("PANEL_STEP_UP_REQUIRED", 401, "Autenticação reforçada necessária.");
    }
  }

  if (from === to) throw new ConflictError(`Evento já está ${transitionLabel(to)}.`);
  if (!canTransition(from, to)) {
    throw new BusinessRuleError(
      `Transição inválida: ${transitionLabel(from)} → ${transitionLabel(to)}.`
    );
  }

  // Regras adicionais por destino:
  // PUBLICAR exige pelo menos uma sessão futura
  if (to === "PUBLISHED") {
    const hasFutureSession = event.sessions.some((s) => s.endsAt > new Date());
    if (!hasFutureSession) {
      throw new BusinessRuleError("Adicione pelo menos uma sessão futura antes de publicar.");
    }
    // Uma proposta só é aprovada depois de a administração registar o
    // acordo comercial. Nas republicações, mantém-se o acordo já aprovado.
    if (!agreement) {
      const existingAgreement = await prisma.eventPaymentAgreement.findUnique({
        where: { eventId: event.id }, select: { id: true },
      });
      if (!existingAgreement) {
        throw new BusinessRuleError("Defina a forma de pagamento do organizador antes de publicar.");
      }
    }
  }
  // F9: cancelar com vendas confirmadas sem plano de reembolso é
  // RECUSADO (o dinheiro dos compradores não pode ficar com o
  // organizador). Só PLATFORM_ADMIN pode cancelar nesse estado — e a
  // liquidação do período fica congelada até os reembolsos concluírem
  // (ver prepareSettlement). Adiar continua permitido e auditado.
  if (to === "CANCELLED" || to === "POSTPONED") {
    const confirmedOrders = await prisma.order.count({
      where: {
        sessionId: { in: event.sessions.map((s) => s.id) },
        status: { in: ["CONFIRMED", "PARTIALLY_REFUNDED"] },
      },
    });
    if (to === "CANCELLED" && confirmedOrders > 0 && ctx.platformRole !== "PLATFORM_ADMIN") {
      throw new BusinessRuleError(
        `Evento com ${confirmedOrders} encomenda(s) confirmada(s) não pode ser cancelado sem plano de reembolso aprovado pela plataforma. Contacte a administração BINF EVENTOS.`,
      );
    }
    if (confirmedOrders > 0) {
      await writeAudit({
        organizationId: event.organizationId,
        actorUserId: ctx.userId,
        action: to === "CANCELLED" ? "event.cancelled" : "event.postponed",
        before: { status: from },
        after: { status: to, confirmedOrdersAffected: confirmedOrders },
      });
    }
  }

  const agreementCurrency = agreement
    ? (await prisma.organization.findUnique({
        where: { id: event.organizationId }, select: { currency: true },
      }))?.currency ?? "AOA"
    : null;

  await prisma.$transaction(async (tx) => {
    if (to === "PUBLISHED" && agreement) {
      await tx.eventPaymentAgreement.upsert({
        where: { eventId: event.id },
        create: {
          eventId: event.id,
          mode: agreement.mode,
          value: agreement.value,
          currency: agreementCurrency ?? "AOA",
          definedByUserId: ctx.userId,
        },
        update: {
          mode: agreement.mode,
          value: agreement.value,
          currency: agreementCurrency ?? "AOA",
          definedByUserId: ctx.userId,
        },
      });
    }
    await tx.event.update({
      where: { id: event.id },
      data: { status: to, ...(to === "PUBLISHED" && { publishedAt: new Date() }) },
    });
  });

  const actionMap: Record<string, "event.published" | "event.suspended" | "event.cancelled" | "event.postponed" | "event.closed"> = {
    PUBLISHED: "event.published",
    SUSPENDED: "event.suspended",
    SOLD_OUT: "event.suspended", // esgotado: auditoria como suspensão automática de venda
    CANCELLED: "event.cancelled",
    POSTPONED: "event.postponed",
    CLOSED: "event.closed",
  };
  const auditAction = actionMap[to];
  if (auditAction) {
    await writeAudit({
      organizationId: event.organizationId,
      actorUserId: ctx.userId,
      action: auditAction,
      before: { status: from },
      after: { status: to },
    });
  }

  // TODO (Domínio 10): notificar compradores em CANCELLED/POSTPONED.
  return { id: event.id, status: to };
}

/** Altera o acordo após confirmação entre as partes. */
export async function updateEventPaymentAgreement(
  ctx: AuthContext,
  eventId: string,
  agreement: { mode: "FIXED_PACKAGE" | "PERCENTAGE" | "TICKET_DISCOUNT"; value: number },
) {
  if (ctx.platformRole !== "PLATFORM_ADMIN") throw new ForbiddenError("admin:platform");
  if (!ctx.panelVerifiedUntil || ctx.panelVerifiedUntil.getTime() <= Date.now()) {
    throw new AppError("PANEL_STEP_UP_REQUIRED", 401, "Autenticação reforçada necessária.");
  }
  const event = await scopedEvent(ctx, eventId);
  const organization = await prisma.organization.findUnique({
    where: { id: event.organizationId }, select: { currency: true },
  });
  const result = await prisma.$transaction(async (tx) => {
    const saved = await tx.eventPaymentAgreement.upsert({
      where: { eventId: event.id },
      create: {
        eventId: event.id, mode: agreement.mode, value: agreement.value,
        currency: organization?.currency ?? "AOA", definedByUserId: ctx.userId,
      },
      update: {
        mode: agreement.mode, value: agreement.value,
        currency: organization?.currency ?? "AOA", definedByUserId: ctx.userId,
      },
      select: { mode: true, value: true, currency: true, updatedAt: true },
    });

    // Percentagem e desconto por bilhete são retroativos por decisão das
    // partes: todas as vendas já confirmadas passam a refletir o novo acordo.
    if (agreement.mode === "PERCENTAGE" || agreement.mode === "TICKET_DISCOUNT") {
      const orders = await tx.order.findMany({
        where: {
          session: { eventId: event.id },
          status: { in: ["CONFIRMED", "PARTIALLY_REFUNDED", "REFUNDED"] },
        },
        select: { id: true, subtotalCents: true, lines: { select: { quantity: true } } },
      });
      for (const order of orders) {
        const ticketCount = order.lines.reduce((sum, line) => sum + line.quantity, 0);
        const commissionCents = agreement.mode === "PERCENTAGE"
          ? Math.round((order.subtotalCents * agreement.value) / 10_000)
          : Math.min(order.subtotalCents, agreement.value * ticketCount);
        await tx.order.update({ where: { id: order.id }, data: { commissionCents } });
      }
      return { saved, recalculatedOrders: orders.length };
    }
    // Um pacote único não depende das vendas. Remove qualquer comissão que
    // tenha sido calculada por um acordo percentual/anterior por bilhete.
    const cleared = await tx.order.updateMany({
      where: {
        session: { eventId: event.id },
        status: { in: ["CONFIRMED", "PARTIALLY_REFUNDED", "REFUNDED"] },
      },
      data: { commissionCents: 0 },
    });
    return { saved, recalculatedOrders: cleared.count };
  });
  await writeAudit({
    organizationId: event.organizationId,
    actorUserId: ctx.userId,
    action: "event.payment_agreement_updated",
    after: sanitizeForAudit({ eventId: event.id, mode: result.saved.mode, value: result.saved.value, recalculatedOrders: result.recalculatedOrders }),
  });
  return result.saved;
}

/** Adicionar sessão a um evento. */
export async function addSession(ctx: AuthContext, input: SessionInput) {
  const event = await scopedEvent(ctx, input.eventId);
  if (["CANCELLED", "COMPLETED", "CLOSED"].includes(event.status)) {
    throw new BusinessRuleError("Evento em estado terminal; sessões não podem ser alteradas.");
  }

  // Sessão não pode começar no passado (tolerância de 1h para criação)
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  if (input.startsAt.getTime() < today.getTime()) {
    throw new BusinessRuleError("A sessão não pode começar no passado.");
  }

  const session = await prisma.eventSession.create({
    data: {
      eventId: event.id,
      venueId: input.venueId ?? null,
      name: input.name ?? null,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      doorsOpenAt: input.doorsOpenAt ?? null,
    },
    select: { id: true, startsAt: true },
  });

  await writeAudit({
    organizationId: event.organizationId,
    actorUserId: ctx.userId,
    action: "session.created",
    after: sanitizeForAudit({ sessionId: session.id, startsAt: input.startsAt.toISOString() }),
  });

  return session;
}

/** Criar recinto (reutilizável entre eventos da organização). */
export async function createVenue(ctx: AuthContext, input: VenueInput) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");

  const venue = await prisma.venue.create({
    data: {
      organizationId: ctx.organizationId,
      name: input.name,
      address: input.address ?? null,
      city: input.city ?? null,
      country: input.country,
      capacity: input.capacity ?? null,
      mapUrl: input.mapUrl ?? null,
    },
    select: { id: true, name: true },
  });

  await writeAudit({
    organizationId: ctx.organizationId,
    actorUserId: ctx.userId,
    action: "venue.created",
    after: sanitizeForAudit(input),
  });

  return venue;
}

/** Listar eventos da organização (isolamento por contexto). */
export async function listEvents(ctx: AuthContext, status?: EventStatus) {
  if (!ctx.organizationId && ctx.platformRole !== "PLATFORM_ADMIN") {
    throw new ForbiddenError("no-active-organization");
  }
  // F-02: event:read não entrega os eventos (nem rascunhos) de outros
  // organizadores da mesma organização. Org-wide só ORG_ADMIN/plataforma.
  const orgWide =
    ctx.platformRole === "PLATFORM_ADMIN" || ctx.permissions.has("org:manage");
  return prisma.event.findMany({
    where: {
      ...(ctx.platformRole === "PLATFORM_ADMIN" ? {} : { organizationId: ctx.organizationId! }),
      ...(orgWide
        ? {}
        : {
            OR: [
              { responsibleUserId: ctx.userId },
              {
                staffMembers: {
                  some: { userId: ctx.userId, role: "ORGANIZER", approvedAt: { not: null } },
                },
              },
            ],
          }),
      ...(status && { status }),
    },
    select: {
      id: true, name: true, slug: true, category: true, status: true,
      publishedAt: true, createdAt: true,
      sessions: { select: { id: true, startsAt: true, endsAt: true }, orderBy: { startsAt: "asc" } },
    },
    orderBy: { createdAt: "desc" },
  });
}

/** Detalhe do evento (escopo da organização). */
export async function getEvent(ctx: AuthContext, eventId: string) {
  return scopedEvent(ctx, eventId);
}

/** Erro explícito para uso indevido (defensivo). */
export function ensureContext(ctx: AuthContext): void {
  if (!ctx.organizationId) throw new AppError("NO_CONTEXT", 412, "Selecione uma organização.");
}
