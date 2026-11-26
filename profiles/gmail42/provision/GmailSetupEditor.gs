// Helper temporal de inicialización y bootstrap para SIAC 4.2 (GAS V8, solo editor).
// NUNCA incluir este archivo en el paquete operativo de 41 archivos ni durante el aprovisionamiento.

function siacGmailSetupEditorGuard_(argCount, mode) {
  return siacGmailGuard_(() => {
    if (argCount !== 0) siacGmailDeny_();
    const properties = PropertiesService.getScriptProperties();
    if (!properties || typeof properties.getProperty !== 'function') siacGmailDeny_();
    const ownerEmail = properties.getProperty('SIAC_GMAIL_OWNER_EMAIL');
    if (typeof ownerEmail !== 'string' || !ownerEmail || siacGmailCanonicalEmail_(ownerEmail) !== ownerEmail) {
      siacGmailDeny_();
    }
    const activeEmail = Session.getActiveUser()?.getEmail();
    const effectiveEmail = Session.getEffectiveUser()?.getEmail();
    if (activeEmail !== ownerEmail || effectiveEmail !== ownerEmail) {
      siacGmailDeny_();
    }
    if (properties.getProperty('SIAC_GMAIL_SETUP_ENABLED') !== 'true' ||
        properties.getProperty('SIAC_GMAIL_DOCS_EXPORT_ENABLED') !== 'false') {
      siacGmailDeny_();
    }
    const provisionEnabled = properties.getProperty('SIAC_GMAIL_PROVISION_ENABLED');
    const provisionMode = properties.getProperty('SIAC_GMAIL_PROVISION_MODE');
    if ((provisionEnabled !== null && provisionEnabled !== 'false') ||
        (provisionMode !== null && provisionMode !== 'dry-run')) {
      siacGmailDeny_();
    }
    const enabled = properties.getProperty('SIAC_GMAIL_ENABLED');
    if (mode === 'paused') {
      if (enabled !== 'false') siacGmailDeny_();
    } else if (mode === 'enabled') {
      if (enabled !== 'true') siacGmailDeny_();
    } else if (mode === 'any-setup') {
      if (enabled !== 'false' && enabled !== 'true') siacGmailDeny_();
    } else {
      siacGmailDeny_();
    }
    return true;
  });
}

function siacGmailSetupInitializeFromEditor() {
  siacGmailSetupEditorGuard_(arguments.length, 'paused');
  return siacGmailInitializeFromEditor_();
}

function siacGmailSetupReconcileFromEditor() {
  siacGmailSetupEditorGuard_(arguments.length, 'paused');
  return siacGmailReconcileFromEditor_();
}

function siacGmailSetupBootstrapInviteFromEditor() {
  siacGmailSetupEditorGuard_(arguments.length, 'any-setup');
  return siacGmailBootstrapInviteFromEditor_();
}

function siacGmailSetupBootstrapCandidateFromEditor() {
  siacGmailSetupEditorGuard_(arguments.length, 'enabled');
  return siacGmailBootstrapCandidateFromEditor_();
}

function siacGmailSetupBootstrapBindFromEditor() {
  siacGmailSetupEditorGuard_(arguments.length, 'enabled');
  return siacGmailBootstrapBindFromEditor_();
}

function siacGmailSetupBootstrapCancelFromEditor() {
  siacGmailSetupEditorGuard_(arguments.length, 'any-setup');
  return siacGmailBootstrapCancelFromEditor_();
}

function siacGmailSetupBootstrapBindReceiptFromEditor() {
  siacGmailSetupEditorGuard_(arguments.length, 'any-setup');
  return siacGmailBootstrapBindReceiptFromEditor_();
}

function siacGmailSetupRecoverAdminAdmissionFromEditor() {
  siacGmailSetupEditorGuard_(arguments.length, 'any-setup');
  return siacGmailRecoverAdminAdmissionFromEditor_();
}
