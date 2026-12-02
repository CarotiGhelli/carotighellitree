# Prompt — La modalità "Tutto" è illeggibile con un albero grande

Copia da qui in giù e incollalo in una nuova conversazione con Claude.

---

Nel sito del mio albero genealogico (contesto tecnico completo in `PROMPT-migliorie.md`
e `PROMPT-visualizzazione.md`, cartella `C:\Users\pietr\Desktop\Programmi Claude\CarotiGhelliTree`)
la modalità di visualizzazione **"Tutto"** (pulsante in toolbar, mostra l'intero albero
invece che solo la famiglia vicina a una persona in focus) è di fatto inutilizzabile con
un albero reale (~170 persone, 6+ generazioni).

## Il problema (guarda gli screenshot allegati alla conversazione)

`computeLayout` disegna **ogni generazione come un'unica riga orizzontale**, tutte le
famiglie di quella generazione una accanto all'altra sulla stessa striscia, per tutte le
~170 persone. Il risultato, anche dopo aver reso il testo leggibile (`fitToScreen` non
scende più sotto una scala minima), resta un disastro da navigare:

- **Bisogna scorrere orizzontalmente all'infinito.** Lo schermo mostra sempre solo una
  fetta strettissima delle 5-6 righe totali; il resto dell'albero è fuori vista a
  sinistra e a destra, senza alcun indizio di cosa c'è oltre il bordo (a parte la
  minimappa, troppo piccola per essere davvero utile a quella scala).
- **Non si distingue una famiglia dall'altra.** Nella stessa riga ci sono decine di
  coppie/famiglie diverse, senza alcuna dinastia comune, semplicemente perché sono nate
  nello stesso periodo. Non c'è modo di capire, guardando lo schermo, se due carte vicine
  sono imparentate o sono due rami completamente estranei che per caso stanno alla stessa
  altezza.
- **Si perde il filo scorrendo.** Anche spostandosi con calma da sinistra a destra, non
  c'è alcun punto di riferimento (intestazioni, etichette di dinastia, separatori forti)
  che aiuti a capire "adesso sto guardando il ramo Caroti Ghelli" oppure "sono passato al
  ramo Signorini".
- I pulsantini "+"/"−" di espandi/comprimi compaiono su moltissime carte contemporaneamente,
  aggiungendo rumore visivo senza che sia chiaro cosa espandono in questo contesto (sono
  pensati per le modalità a focus, non per "Tutto").

In pratica "Tutto" è nato per un albero piccolo (poche decine di persone, come nei dati
di esempio) e non regge un albero di famiglia vero.

## L'obiettivo (non negoziabile)

Una persona che apre "Tutto" deve poter capire **a colpo d'occhio quali carte appartengono
alla stessa famiglia/dinastia** e deve potersi **orientare senza perdersi**, anche
scorrendo. Non è accettabile una soluzione che "renda solo un po' più leggibile" lo stato
attuale (l'ho già provato): va ripensata l'esperienza, non solo la grafica.

## Idee possibili (scegli/combina quella che funziona meglio, o proponi di meglio)

Prima di implementare, valuta i compromessi e proponimeli — è una modifica che cambia
l'esperienza principale del sito, quindi voglio vedere le opzioni prima che tu scelga
quella definitiva.

1. **Sostituire "Tutto" con un indice dei capostipiti.** Invece di disegnare tutte le
   170 persone, mostra un elenco/griglia delle "radici" dell'albero (persone senza
   genitori registrati, o i cognomi principali) — cliccandone una si entra in modalità
   Discendenti/Famiglia su quella persona, che già funziona bene. "Tutto" diventa un
   punto di partenza per esplorare, non un tentativo di mostrare tutto insieme.
2. **Un albero per dinastia, impilati verticalmente invece che schiacciati in righe
   condivise.** Ogni gruppo di persone collegate tra loro (componente connessa del
   grafo di parentela) viene disegnato come un proprio sotto-albero compatto (con lo
   stesso motore di layout ricorsivo già usato per Famiglia/Ascendenti/Discendenti),
   con un titolo sopra (es. il cognome o la persona più anziana) e uno spazio netto tra
   un gruppo e il successivo. Si scorre in verticale tra gruppi, non in orizzontale
   dentro un'unica striscia.
3. **Raggruppamento visivo per cognome/dinastia dentro la vista attuale**: bande di
   sfondo colorate (o etichette sopra ogni cluster) che segnalano dove inizia e finisce
   un gruppo di famiglie imparentate, mantenendo il layout a righe ma rendendo evidenti
   i confini.
4. Una combinazione: indice dei capostipiti come schermata iniziale di "Tutto", con la
   possibilità di passare a una vista d'insieme (opzione 2) solo se l'utente lo chiede
   esplicitamente.

## Verifica (obbligatoria prima di pubblicare)

- Prova con i dati reali (~170 persone, non i dati di esempio): la soluzione deve
  reggere a quella scala, non solo su un albero piccolo.
- **Genera degli screenshot della vista e mostrameli**, prima e dopo, sia a schermo
  intero sia dopo aver scorso/zoomato, così si vede se davvero si riesce a seguire una
  famiglia con lo sguardo.
- Fai provare (a parole, ragionando come farebbe un utente) il percorso: "trova la
  famiglia di un cognome X partendo da 'Tutto'" — deve essere rapido e senza perdersi.
- Controlla che le altre modalità (Famiglia, Ascendenti, Discendenti) restino invariate
  e che la ricerca continui a poter aprire una persona anche se è "nascosta" da questa
  nuova vista (come già fa oggi con `openFocus`).

## ⚠️ Regole critiche (sempre)

- L'anteprima locale scrive sul database di PRODUZIONE: non innescare mai `save()`
  durante i test (intercetta `window.db`/stub come già fatto nelle sessioni precedenti,
  o usa `?db=test` per lavorare su un albero separato). Non toccare mai i dati veri.
- Non rompere le funzionalità esistenti: modalità Famiglia/Ascendenti/Discendenti,
  ricerca, editor, selezione multipla, cronologia/versioni, export GEDCOM/PNG/stampa,
  minimappa, login Google. Incrementa `?v=N` su css/js ad ogni modifica.
- Committa e pusha tu quando la modifica è verificata; Vercel pubblica automaticamente.
