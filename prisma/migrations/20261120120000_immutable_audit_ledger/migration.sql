-- F7: livro-razão e auditoria imutáveis NA BASE, não só por convenção.
-- Qualquer UPDATE/DELETE em audit_logs ou financial_ledger_entries é
-- rejeitado, mesmo vindo de bug/rota futura ou acesso direto com o
-- utilizador da aplicação. Correções financeiras = lançamento
-- compensatório novo (ADJUSTMENT), nunca editar/apagar o original.
-- Nota: o dono da base (superuser/owner) pode sempre remover triggers;
-- em produção, ligar a app com utilizador sem UPDATE/DELETE nestas
-- tabelas como defesa adicional.

CREATE OR REPLACE FUNCTION reject_immutable_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Tabela imutável (append-only): % em % não é permitido', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'raise_exception';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_logs_immutable ON "audit_logs";
CREATE TRIGGER audit_logs_immutable
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_mutation();

DROP TRIGGER IF EXISTS financial_ledger_entries_immutable ON "financial_ledger_entries";
CREATE TRIGGER financial_ledger_entries_immutable
  BEFORE UPDATE OR DELETE ON "financial_ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_mutation();
