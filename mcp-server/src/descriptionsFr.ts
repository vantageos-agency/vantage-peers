/**
 * The French half of every served tool description (mcp-standard C-19). A tool description is served as
 * "<English> / <French>" in its one `description` field. The English text is
 * the one each `defineTool(...)` call declares, unchanged; the French text is
 * read from this map. `composeServedDescription` below is the only place the
 * two are joined, and `defineTool` (registerTool.ts) is its only caller.
 *
 * Each entry is ONE short French sentence that keeps the trigger phrase of the
 * tool; the detail stays in the English half. Tool names and field names stay
 * as they are.
 * The key set is the set of served tools: test/c19-bilingual-descriptions.test.ts
 * fails on a served tool with no entry and on an entry naming no served tool.
 */

/** Separator between the two halves: the shape mcp-doctor C-19 reads. */
export const BILINGUAL_SEPARATOR = " / ";

/** French description per served tool name. */
export const TOOL_DESCRIPTIONS_FR: Readonly<Record<string, string>> = {
	add_fix_attempt:
		"À utiliser quand une tentative de correction, réussie ou non, vient d'être faite.",
	add_repo_mapping:
		"À utiliser quand un dépôt doit être surveillé, changer d'orchestrateur ou être déclaré sans propriétaire.",
	add_task_dependency:
		"À utiliser quand une tâche dépend d'un travail préalable qui ne figure pas encore dans dependsOn.",
	billing_summary_by_project:
		"À utiliser quand il faut une base de refacturation ou un audit du temps facturé.",
	block_task:
		"À utiliser quand une dépendance externe ou une donnée manquante empêche d'avancer.",
	bulk_complete_tasks:
		"À utiliser quand il faut nettoyer en masse les tâches automatiques de relevé des messages.",
	bulk_delete_tasks:
		"À utiliser quand il faut purger des piles de tâches de test ou de planificateur.",
	check_messages:
		"À utiliser quand une session démarre ou reprend après une longue pause, pour vider la boîte de réception.",
	check_repo_routing:
		"À utiliser quand il faut trouver les dépôts sans propriétaire ou sans relecteur, ou les mappings orphelins.",
	checkout_task:
		"À utiliser quand plusieurs orchestrateurs peuvent se disputer une tâche, avant start_task.",
	claim_upload:
		"À utiliser quand un fichier vient d'être envoyé à l'URL, avant de l'ingérer ou de le valider.",
	complete_task:
		"À utiliser quand tous les livrables sont validés et vérifiés, preuve à l'appui.",
	correct_task_segment:
		"À utiliser quand la clôture ou la pause est refusée parce qu'un segment de travail a une durée invraisemblable.",
	create_briefing_note:
		"À utiliser quand une discussion d'architecture, de produit ou d'exploitation doit être consignée durablement.",
	create_fix_pattern:
		"À utiliser quand un bug non trivial vient d'être résolu et que la solution doit être réutilisable.",
	create_mission:
		"À utiliser quand une initiative à plusieurs tâches doit être suivie de bout en bout.",
	create_recurring_task:
		"À utiliser quand un travail se répète, comme un point quotidien ou une revue hebdomadaire.",
	create_task:
		"À utiliser quand il faut déléguer un travail, suivre un livrable ou créer une étape d'un plan de mission.",
	debate_get_room:
		"À utiliser quand un message [DEBATE-TURN] signale des tours omis ou que la transcription entière est nécessaire.",
	debate_post_turn:
		"À utiliser quand un message [DEBATE-TURN] vous demande votre tour.",
	delete_message:
		"À utiliser quand il faut rétracter un message diffusé par erreur ou sensible avant sa lecture.",
	delete_recurring_task:
		"À utiliser quand un processus récurrent est abandonné et ne doit plus jamais générer de tâches.",
	delete_task:
		"À utiliser quand il faut supprimer une tâche créée par erreur ou un artefact de test.",
	erase_fix_pattern:
		"À utiliser quand un fix pattern a été enregistré par erreur ou porte un contenu à faire disparaître.",
	erase_memory:
		"À utiliser quand un secret collé dans une mémoire ne doit plus pouvoir être retrouvé.",
	erase_row:
		"À utiliser quand un contenu rédigé doit disparaître définitivement.",
	export_okf_bundle:
		"À utiliser quand il faut exporter un instantané d'un namespace pour un catalogue, un RAG ou un audit.",
	fail_task:
		"À utiliser quand le travail a réellement été tenté et n'a pas abouti.",
	generate_upload_url:
		"À utiliser quand un fichier doit être envoyé avant son ingestion.",
	get_briefing_note:
		"À utiliser quand un noteId est connu et que la fiche complète est nécessaire.",
	get_bulk_complete_run:
		"À utiliser quand un appel à bulk_complete_tasks a signalé qu'il restait des tâches à traiter en arrière-plan.",
	get_diary:
		"À utiliser quand il faut revoir ce qu'un orchestrateur a fait un jour donné.",
	get_episode:
		"À utiliser quand un episodeId est connu et que la fiche complète est nécessaire.",
	get_fix_pattern:
		"À utiliser quand un patternId est connu et que l'historique des tentatives est nécessaire.",
	get_github_owner_bindings:
		"À utiliser quand il faut voir quels dépôts vous pouvez mapper ou auditer les mappings sans preuve GitHub.",
	get_memory:
		"À utiliser quand un memoryId est connu et que la fiche complète est nécessaire.",
	get_message:
		"À utiliser quand un messageId est connu et que la ligne brute est nécessaire.",
	get_mission:
		"À utiliser quand il faut l'état de référence d'une mission avant d'assigner des tâches ou de rendre compte.",
	get_mission_template:
		"À utiliser quand il faut inspecter les étapes d'un modèle avant de l'instancier.",
	get_owner_tool_usage:
		"À utiliser quand il faut savoir ce que l'accueil d'une personne doit encore présenter, quel que soit le client IA utilisé.",
	get_profile:
		"À utiliser quand il faut vérifier l'état, les capacités ou la tâche en cours d'un pair avant de lui confier du travail.",
	get_recurring_task:
		"À utiliser quand il faut la planification, l'assigné et la dernière exécution d'un modèle récurrent.",
	get_repo_route:
		"À utiliser quand il faut savoir qui possède et qui relit un dépôt avant d'ouvrir une pull request.",
	get_task:
		"À utiliser quand un taskId est connu et que la fiche complète est nécessaire.",
	get_tool_usage:
		"À utiliser quand il faut voir quels outils une personne ou un agent a déjà essayés.",
	hybrid_search:
		"À utiliser quand une requête a besoin à la fois du sens et des termes exacts.",
	import_okf_bundle:
		"À utiliser quand il faut restaurer un instantané, migrer des données ou rejouer un export.",
	improvisation_digest:
		"À utiliser quand on audite le taux de citation d'un sprint ou d'un orchestrateur.",
	instantiate_template_into_mission:
		"À utiliser quand une mission vient d'être créée et doit recevoir les tâches d'un modèle standard.",
	link_issue_to_pattern:
		"À utiliser quand un fix pattern vient d'être créé pour une issue.",
	list_blocked_on_me:
		"À utiliser quand il faut voir qui attend après vous, après check_messages ou avant de prendre un nouveau travail.",
	list_briefing_notes:
		"À utiliser quand il faut revoir les discussions récentes sur un sujet.",
	list_broadcast_status:
		"À utiliser quand il faut confirmer que tous les destinataires ont accusé réception d'une annonce.",
	list_diaries:
		"À utiliser quand il faut revoir l'historique récent ou auditer une période d'activité.",
	list_episodes:
		"À utiliser quand il faut énumérer les épisodes par namespace ou par auteur avant un rappel ou un audit.",
	list_fix_patterns:
		"À utiliser quand il faut auditer la base de connaissances ou les patterns d'un projet.",
	list_memories:
		"À utiliser quand il faut auditer le contenu d'un namespace ou parcourir toutes ses entrées sans requête.",
	list_messages:
		"À utiliser quand on audite, récapitule ou débogue les messages d'un jour donné.",
	list_missions:
		"À utiliser quand il faut auditer les missions actives ou les retrouver par pilote ou par projet.",
	list_peers:
		"À utiliser quand il faut confirmer qui est actif avant de confier un travail ou d'envoyer un message.",
	list_recurring_tasks:
		"À utiliser quand il faut auditer les planifications actives.",
	list_repo_mappings:
		"À utiliser quand il faut auditer les dépôts surveillés avant d'ajouter un mapping.",
	list_tasks:
		"À utiliser quand il faut vérifier le backlog ou les tâches d'un projet.",
	list_tasks_by_mission:
		"À utiliser quand il faut suivre l'avancement d'une mission ou trouver ses tâches ouvertes ou bloquées.",
	mark_as_read:
		"À utiliser quand un lot de messages renvoyé par check_messages vient d'être traité.",
	next_task:
		"À utiliser quand un cycle de travail commence, pour savoir quoi faire ensuite.",
	pause_recurring_task:
		"À utiliser quand des congés, un gel ou une indisponibilité imposent de suspendre la génération de tâches.",
	pause_task:
		"À utiliser quand vous quittez une tâche en cours et que sa durée ne doit plus courir.",
	recall:
		"À utiliser quand on cherche des décisions, règles ou faits passés par le sens plutôt que par les mots exacts.",
	remove_repo_mapping:
		"À utiliser quand un dépôt est archivé ou ne doit plus générer de notifications.",
	reorder_queue:
		"À utiliser quand il faut fixer ou effacer l'ordre du backlog d'un agent.",
	resume_recurring_task:
		"À utiliser quand une pause est terminée et que la génération automatique doit reprendre.",
	resume_task:
		"À utiliser quand il faut relancer le chronomètre d'une tâche mise en pause.",
	search_briefing_notes_by_keyword:
		"À utiliser quand on cherche des briefings sur un sujet et que les filtres de list_briefing_notes sont trop larges.",
	search_episodes_by_keyword:
		"À utiliser quand la recherche sémantique d'épisodes ne suffit pas et qu'un terme précis est connu.",
	search_episodes_by_semantic:
		"À utiliser quand on veut retrouver des événements passés par intention (échecs, leçons, contextes similaires).",
	search_fix_patterns:
		"À utiliser quand vous allez corriger un bug, pour réutiliser d'abord un correctif validé.",
	search_messages_by_keyword:
		"À utiliser quand on cherche des messages par sujet, par exemple pour un audit après incident.",
	search_tasks_by_keyword:
		"À utiliser quand on cherche des tâches par sujet ou mot-clé et que les filtres de list_tasks sont trop larges.",
	send_message:
		"À utiliser quand il faut prévenir des pairs d'une tâche terminée, d'une passation ou d'une décision.",
	set_summary:
		"À utiliser quand une session démarre ou change nettement de sujet, pour que les pairs voient ce que vous faites.",
	soft_delete_document:
		"À utiliser quand un document doit être retiré de la base de connaissances.",
	soft_delete_memory:
		"À utiliser quand il faut retirer un fait périmé ou une règle remplacée sans perte définitive.",
	start_task:
		"À utiliser quand vous prenez une tâche en main, comme toute première action.",
	store_document_chunked:
		"À utiliser quand un document doit être ingéré dans la base de connaissances.",
	store_episode:
		"À utiliser quand une tâche non triviale est terminée ou qu'un échec ou un succès inattendu survient.",
	store_memory:
		"À utiliser quand une décision, une règle ou une leçon doit persister d'une session à l'autre.",
	text_search:
		"À utiliser quand les mots ou l'ID à trouver sont connus exactement.",
	unpark_task:
		"À utiliser quand un livrable a désormais besoin du travail mis en réserve.",
	update_briefing_note:
		"À utiliser quand il faut ajouter des décisions, corriger le contenu ou relier des mémoires d'une note.",
	update_mission:
		"À utiliser quand il faut faire avancer le statut ou la progression, ou changer de pilote ou d'agents en cours de route.",
	update_mission_status:
		"À utiliser quand seul le statut de la mission change.",
	update_mission_template:
		"À utiliser quand il faut définir ou affiner un modèle de mission réutilisable.",
	update_profile:
		"À utiliser quand une session démarre ou que le rôle ou les capacités changent.",
	update_recurring_task:
		"À utiliser quand il faut changer l'assigné, l'horaire ou la priorité d'un modèle récurrent.",
	update_task:
		"À utiliser quand il faut réassigner, reprioriser ou compléter une tâche sans la recréer.",
	validate_fix:
		"À utiliser quand une tentative a réussi et devient la solution de référence.",
	whoami:
		"À utiliser quand un appel a besoin de votre ID d'agent, de votre nom ou de vos namespaces.",
	write_diary:
		"À utiliser quand une session se termine, pour consigner les réalisations, les leçons et les blocages.",
};

/** "<English> / <French>"; a tool with no French entry is served as is (the C-19 suite fails on it). */
export function composeServedDescription(
	name: string,
	english: string,
): string {
	if (!Object.hasOwn(TOOL_DESCRIPTIONS_FR, name)) return english;
	return `${english}${BILINGUAL_SEPARATOR}${TOOL_DESCRIPTIONS_FR[name]}`;
}
