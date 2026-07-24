/**
 * Safe Zone Pro — логика панели.
 *
 * Сигнатуры API ниже сверены с официальным types.d.ts из
 * github.com/AdobeDocs/uxp-premiere-pro и подтверждены на живом Premiere
 * 26.3.0 в процессе отладки (importFiles, executeTransaction,
 * SequenceEditor.createInsertProjectItemAction).
 *
 * НЕ подтверждено и требует отдельной проверки:
 *  - removeAllSafeZones(): использует TrackItemSelection/createRemoveItemsAction,
 *    точный способ создания пустого TrackItemSelection не найден в открытой
 *    документации на момент написания. Если кнopка "Убрать все зоны" упадёт
 *    с ошибкой — присылай стектрейс, будем донастраивать отдельно.
 *  - Блокировка трека (setLocked/isLocked) в UXP на данный момент недоступна
 *    (подтверждено обсуждением в Adobe community, лежит в разделе feature
 *    requests) — этот функционал убран, трек НЕ блокируется автоматически.
 */

const premierepro = require("premierepro");
const fs = require("uxp").storage.localFileSystem;

const PREFIX = "SAFE_ZONE_"; // по этому префиксу ищем и удаляем клипы

let config = null;

async function loadConfig() {
  const pluginFolder = await fs.getPluginFolder();
  const configFile = await pluginFolder.getEntry("zones-config.json");
  const text = await configFile.read();
  config = JSON.parse(text);
  document.getElementById("meta").textContent =
    `Zones updated: ${config.updated}`;
}

function renderButtons() {
  const container = document.getElementById("zoneButtons");
  container.innerHTML = "";

  Object.entries(config.platforms).forEach(([key, platform]) => {
    const btn = document.createElement("div");
    btn.className = "zone-btn";
    btn.id = `btn_${key}`;
    btn.innerHTML = `
      <span class="row">
        <span class="dot" style="background:${platform.color}"></span>
        ${platform.label}
      </span>
      <span>+</span>
    `;
    btn.addEventListener("click", () => addSafeZone(key, platform));
    container.appendChild(btn);
  });
}

function setStatus(text) {
  document.getElementById("status").textContent = text;
}

async function addSafeZone(platformKey, platform) {
  setStatus(`Добавляю ${platform.label}...`);

  try {
    const project = await premierepro.Project.getActiveProject();
    if (!project) {
      setStatus("Нет открытого проекта.");
      return;
    }

    const sequence = await project.getActiveSequence();
    if (!sequence) {
      setStatus("Нет активной секвенции. Открой таймлайн.");
      return;
    }
    console.log("STEP -1 OK: active sequence name =", sequence.name);

    // Проверяем, нет ли уже этой зоны на таймлайне — не плодим дубликаты
    const targetName = `${PREFIX}${platformKey}`;
    const existingTrackCount = await sequence.getVideoTrackCount();
    for (let i = 0; i < existingTrackCount; i++) {
      const track = await sequence.getVideoTrack(i);
      const items = await track.getTrackItems(
        premierepro.Constants.TrackItemType.CLIP,
        false
      );
      for (const item of items) {
        const name = await item.getName();
        if (name === targetName) {
          console.log("STEP -0.5: дубликат найден, пропускаем вставку");
          setStatus(`${platform.label} уже на таймлайне.`);
          markActive(platformKey);
          return;
        }
      }
    }

    // 1. импортируем SVG-оверлей как медиа-файл проекта
    const pluginFolder = await fs.getPluginFolder();
    const overlayEntry = await pluginFolder.getEntry(
      `overlays/${platform.filename}.png`
    );
    const overlayPath = overlayEntry.nativePath;
    console.log("STEP 0 OK: overlayPath =", overlayPath);

    const insertionBinRaw = await project.getInsertionBin();
    console.log("STEP 0b OK: insertionBinRaw =", insertionBinRaw);

    // getInsertionBin() возвращает generic ProjectItem — методы бина (getItems)
    // доступны только после явного каста в FolderItem
    const insertionBin = await premierepro.FolderItem.cast(insertionBinRaw);
    console.log("STEP 0c OK: insertionBin (cast) =", insertionBin);

    // importFiles(filePaths: string[], suppressUI?: boolean, targetBin?: ProjectItem, asNumberedStills?: boolean)
    // Возвращает Promise<boolean> — НЕ массив импортированных элементов!
    const importSuccess = await project.importFiles(
      [overlayPath],
      true, // suppressUI
      insertionBin, // targetBin
      false // asNumberedStills
    );
    console.log("STEP 1 OK: importSuccess =", importSuccess);

    if (!importSuccess) {
      setStatus("Ошибка импорта оверлея.");
      return;
    }

    // importFiles не возвращает сам ProjectItem — ищем его в целевом бине по имени.
    // insertionBin — это FolderItem, у которого есть getItems() -> ProjectItem[]
    const binItems = await insertionBin.getItems();
    console.log(
      "STEP 1b: binItems names =",
      binItems.map((i) => i.name)
    );

    const projectItem = binItems.find((item) =>
      item.name.startsWith(platform.filename)
    );
    if (!projectItem) {
      setStatus("Импортировалось, но не нашли клип в бине. Смотри консоль.");
      return;
    }
    console.log("STEP 1c OK: projectItem found", projectItem.name);

    // переименование — createSetNameAction и executeTransaction ОБА должны
    // вызываться внутри lockedAccess (не только execute, но и сам create)
    project.lockedAccess(() => {
      const renameAction = projectItem.createSetNameAction(
        `${PREFIX}${platformKey}`
      );
      project.executeTransaction((compoundAction) => {
        compoundAction.addAction(renameAction);
      }, "Rename safe zone clip");
    });
    console.log("STEP 2 OK: renamed");

    // вставка на таймлайн — через SequenceEditor + Action
    const editor = await premierepro.SequenceEditor.getEditor(sequence);
    console.log("STEP 3 OK: editor", editor);

    const insertionTime = await premierepro.TickTime.createWithSeconds(0);
    const trackCount = await sequence.getVideoTrackCount();
    console.log("STEP 4 OK: trackCount =", trackCount);

    // Проверяем верхний существующий трек — если он пустой (например, остался
    // от предыдущей safe zone после удаления), кладём оверлей туда вместо
    // создания нового трека. Иначе — создаём новый (индекс = trackCount).
    let targetTrackIndex = trackCount;
    if (trackCount > 0) {
      const topTrack = await sequence.getVideoTrack(trackCount - 1);
      const topTrackItems = await topTrack.getTrackItems(
        premierepro.Constants.TrackItemType.CLIP,
        false
      );
      console.log(
        "STEP 4b: top track items count =",
        topTrackItems.length
      );
      if (topTrackItems.length === 0) {
        targetTrackIndex = trackCount - 1;
        console.log(
          "STEP 4c: верхний трек пуст, используем его вместо нового:",
          targetTrackIndex
        );
      }
    }

    // overwrite (не insert!) — не сдвигает клипы на остальных треках.
    project.lockedAccess(() => {
      project.executeTransaction((compoundAction) => {
        const insertAction = editor.createOverwriteItemAction(
          projectItem,
          insertionTime,
          targetTrackIndex,
          -1 // audioTrackIndex: -1 = без аудио
        );
        compoundAction.addAction(insertAction);
      }, "Insert safe zone clip");
    });
    console.log("STEP 6 OK: clip inserted on track", targetTrackIndex);

    // растягиваем клип на всю длину секвенции.
    const newTrack = await sequence.getVideoTrack(targetTrackIndex);
    const newTrackItems = await newTrack.getTrackItems(
      premierepro.Constants.TrackItemType.CLIP,
      false
    );
    console.log("STEP 7: newTrackItems count =", newTrackItems.length);

    const insertedItem = newTrackItems[0];
    if (!insertedItem) {
      setStatus("Клип вставлен, но не нашли его для растягивания по длине.");
      return;
    }

    // sequence.getOutPoint() — это рабочая область (work area), а не длина
    // секвенции; по умолчанию она не задана и возвращает служебное значение.
    // Реальный конец секвенции вычисляем как максимальный getEndTime()
    // среди клипов на всех треках (кроме только что созданного нашего).
    let maxEndSeconds = 0;
    for (let i = 0; i < trackCount; i++) {
      if (i === targetTrackIndex) continue; // не учитываем наш собственный клип
      const track = await sequence.getVideoTrack(i);
      const items = await track.getTrackItems(
        premierepro.Constants.TrackItemType.CLIP,
        false
      );
      for (const item of items) {
        const endTime = await item.getEndTime();
        if (endTime.seconds > maxEndSeconds) {
          maxEndSeconds = endTime.seconds;
        }
      }
    }
    console.log("STEP 8: computed maxEndSeconds =", maxEndSeconds);

    if (maxEndSeconds <= 0) {
      setStatus(`${platform.label} добавлен (пустая секвенция, не растягиваем).`);
      markActive(platformKey);
      return;
    }

    const sequenceEnd = await premierepro.TickTime.createWithSeconds(
      maxEndSeconds
    );

    project.lockedAccess(() => {
      const setEndAction = insertedItem.createSetEndAction(sequenceEnd);
      project.executeTransaction((compoundAction) => {
        compoundAction.addAction(setEndAction);
      }, "Extend safe zone to sequence length");
    });
    console.log("STEP 9 OK: stretched to", maxEndSeconds, "seconds");

    markActive(platformKey);
    setStatus(`${platform.label} добавлен на таймлайн.`);
  } catch (err) {
    console.error(err);
    setStatus(`Ошибка: ${err.message || err}`);
  }
}

function markActive(platformKey) {
  const btn = document.getElementById(`btn_${platformKey}`);
  if (btn) btn.classList.add("active");
}

function clearActiveStates() {
  document
    .querySelectorAll(".zone-btn.active")
    .forEach((el) => el.classList.remove("active"));
}

async function removeAllSafeZones() {
  setStatus("Удаляю все зоны...");

  try {
    const project = await premierepro.Project.getActiveProject();
    const sequence = await project.getActiveSequence();
    const editor = await premierepro.SequenceEditor.getEditor(sequence);
    const trackCount = await sequence.getVideoTrackCount();

    let foundItems = [];

    for (let i = 0; i < trackCount; i++) {
      const track = await sequence.getVideoTrack(i);
      const items = await track.getTrackItems(
        premierepro.Constants.TrackItemType.CLIP,
        false
      );

      for (const item of items) {
        const name = await item.getName();
        console.log("REMOVE CHECK: trackItem name =", name);
        if (name && name.startsWith(PREFIX)) {
          foundItems.push(item);
        }
      }
    }

    console.log("STEP R1: найдено safe zone клипов =", foundItems.length);

    if (foundItems.length === 0) {
      clearActiveStates();
      setStatus("Активных зон на таймлайне не найдено.");
      return;
    }

    // Официальный способ: статический createEmptySelection принимает колбэк,
    // который получает готовый TrackItemSelection — конструктор new не существует.
    let selection;
    project.lockedAccess(() => {
      premierepro.TrackItemSelection.createEmptySelection((sel) => {
        selection = sel;
        foundItems.forEach((item) => selection.addItem(item));
      });

      const removeAction = editor.createRemoveItemsAction(
        selection,
        false, // ripple
        premierepro.Constants.MediaType.VIDEO,
        false // shiftOverLapping
      );

      project.executeTransaction((compoundAction) => {
        compoundAction.addAction(removeAction);
      }, "Remove safe zones");
    });
    console.log("STEP R5: removed from timeline");

    // Удаляем сам ProjectItem из бина проекта — найденные на таймлайне клипы
    // были переименованы под тем же PREFIX, но сам ProjectItem в бине
    // остаётся отдельным объектом, его нужно удалить отдельно.
    const insertionBinRaw = await project.getInsertionBin();
    const insertionBin = await premierepro.FolderItem.cast(insertionBinRaw);
    const binItems = await insertionBin.getItems();
    const binItemsToRemove = binItems.filter(
      (item) => item.name && item.name.startsWith(PREFIX)
    );
    console.log(
      "STEP R6: bin items to remove =",
      binItemsToRemove.map((i) => i.name)
    );

    if (binItemsToRemove.length > 0) {
      project.lockedAccess(() => {
        project.executeTransaction((compoundAction) => {
          binItemsToRemove.forEach((item) => {
            const removeFromBinAction = insertionBin.createRemoveItemAction(
              item
            );
            compoundAction.addAction(removeFromBinAction);
          });
        }, "Remove safe zone project items");
      });
      console.log("STEP R7: removed from bin");
    }

    clearActiveStates();
    setStatus(`Удалено зон: ${foundItems.length}.`);
  } catch (err) {
    console.error(err);
    setStatus(`Ошибка удаления: ${err.message || err}`);
  }
}

document
  .getElementById("removeAll")
  .addEventListener("click", removeAllSafeZones);

loadConfig()
  .then(renderButtons)
  .catch((err) => {
    console.error(err);
    setStatus("Не удалось загрузить конфиг зон.");
  });