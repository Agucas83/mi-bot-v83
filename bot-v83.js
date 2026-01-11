const WebSocket = require('ws');
const fs = require('fs');

// ===== Configuración de sesión =====
const token = 'MQXGJHTdpDM8329';
const appId = 1089;

const STAKE = 1;                 // USD por operación
const MAX_SESSION_LOSS = 5;      // USD pérdida máxima por sesión
const MAX_CONSECUTIVE_LOSSES = 3;
const COOLDOWN_MS = 2 * 60 * 1000;   // 2 minutos
const OPERATION_INTERVAL_MS = 30 * 1000; // 30s entre intentos (si no hay cooldown)
const MAX_OPERATIONS = 20;
const DURATION_MINUTES = 5;      // duración del contrato en minutos (3–10 recomendado)
const SYMBOL = 'R_75';           // índice sintético
const CONTRACT_TYPE = 'CALL';    // 'CALL' o 'PUT'

// ===== Estado =====
let ws;
let operationCount = 0;
let sessionPnL = 0;
let consecutiveLosses = 0;
let inCooldown = false;
let resultados = [];

// ===== Archivos =====
fs.writeFileSync('resultados.csv', 'Operacion,ContratoID,Estado,Profit,Acumulado\n');
fs.writeFileSync('resultados.json', JSON.stringify([], null, 2));

// ===== Utilidades =====
function logCSV(op, id, status, profit, acumulado) {
  fs.appendFileSync('resultados.csv', `${op},${id},${status},${profit},${acumulado}\n`);
}
function saveJSON() {
  fs.writeFileSync('resultados.json', JSON.stringify(resultados, null, 2));
}
function mostrarEstadisticasFinales() {
  const gananciaTotal = sessionPnL.toFixed(2);
  const ganadas = resultados.filter(r => r.estado === 'won').length;
  const porcentaje = resultados.length ? ((ganadas / resultados.length) * 100).toFixed(2) : '0.00';
  console.log('📊 Estadísticas:');
  console.log(`💵 Ganancia acumulada: ${gananciaTotal} USD`);
  console.log(`✅ Ganadas: ${ganadas}/${resultados.length} (${porcentaje}%)`);
}

// ===== Seguridad de sesión =====
function debeDetener() {
  if (sessionPnL <= -MAX_SESSION_LOSS) {
    console.log(`⛔ Límite de pérdida de sesión alcanzado (${MAX_SESSION_LOSS} USD). Deteniendo.`);
    return true;
  }
  if (consecutiveLosses >= MAX_CONSECUTIVE_LOSSES) {
    console.log(`⛔ ${MAX_CONSECUTIVE_LOSSES} pérdidas consecutivas. Activando cooldown y deteniendo sesión.`);
    return true;
  }
  if (operationCount >= MAX_OPERATIONS) {
    console.log('✅ Máximo de operaciones alcanzado. Fin de sesión.');
    return true;
  }
  return false;
}

function iniciarCooldown() {
  inCooldown = true;
  console.log(`🕒 Cooldown de ${COOLDOWN_MS / 60000} minutos tras pérdida.`);
  setTimeout(() => {
    inCooldown = false;
    console.log('✅ Cooldown finalizado. Se puede reintentar.');
    intentarOperacion();
  }, COOLDOWN_MS);
}

// ===== Flujo principal =====
function conectar() {
  ws = new WebSocket(`wss://ws.derivws.com/websockets/v3?app_id=${appId}`);

  ws.on('open', () => {
    console.log('🔌 Conectado a Deriv WebSocket...');
    ws.send(JSON.stringify({ authorize: token }));
  });

  ws.on('message', (data) => {
    const response = JSON.parse(data);

    if (response.msg_type === 'authorize' && response.authorize) {
      console.log('✅ Autorizado como:', response.authorize.loginid);
      intentarOperacion();
    }

    if (response.msg_type === 'buy') {
      const contractId = response.buy.contract_id;
      console.log(`📈 Operación #${operationCount} ejecutada`);
      console.log('🆔 Contrato ID:', contractId);
      console.log('📝 Detalles:', response.buy.longcode);
      trackContrato(contractId, operationCount);
    }

    if (response.msg_type === 'proposal_open_contract') {
      procesarResultado(response.proposal_open_contract);
    }

    if (response.error) {
      console.error('❌ Error:', response.error.message);
      cerrar();
    }
  });

  ws.on('error', (err) => {
    console.error('❌ Error de conexión:', err.message);
  });

  ws.on('close', () => {
    console.log('🔒 Conexión cerrada');
  });
}

function intentarOperacion() {
  if (debeDetener()) {
    mostrarEstadisticasFinales();
    cerrar();
    return;
  }
  if (inCooldown) {
    console.log('⏳ En cooldown, esperando...');
    return;
  }

  setTimeout(() => {
    operationCount++;
    console.log(`🚀 Enviando operación #${operationCount}...`);
    const buyRequest = {
      buy: 1,
      price: STAKE,  // precio = stake (para opciones digitales)
      parameters: {
        amount: STAKE,
        basis: 'stake',
        contract_type: CONTRACT_TYPE,
        currency: 'USD',
        duration: DURATION_MINUTES,
        duration_unit: 'm', // minutos
        symbol: SYMBOL
      }
    };
    ws.send(JSON.stringify(buyRequest));
  }, OPERATION_INTERVAL_MS);
}

// Mapa de seguimiento por contrato
const contratosPendientes = new Map();

function trackContrato(contractId, opNum) {
  contratosPendientes.set(contractId, { opNum, intentos: 0 });
  // Se iniciará consultas cada 3s
  const intervalId = setInterval(() => {
    const info = contratosPendientes.get(contractId);
    if (!info) return;
    info.intentos++;
    ws.send(JSON.stringify({ proposal_open_contract: 1, contract_id: contractId }));
    // Por seguridad, si se exceden 200 intentos (~10 min), se detiene
    if (info.intentos > 200) {
      clearInterval(intervalId);
      contratosPendientes.delete(contractId);
      console.log('⚠️ Tiempo máximo de seguimiento alcanzado para contrato:', contractId);
    }
  }, 3000);
  infoIntervalos.set(contractId, intervalId);
}

const infoIntervalos = new Map();

function procesarResultado(contract) {
  const { contract_id: id, is_sold, profit, status } = contract;
  if (!contratosPendientes.has(id)) return;

  if (is_sold) {
    // Detener intervalos
    const intervalId = infoIntervalos.get(id);
    if (intervalId) clearInterval(intervalId);
    infoIntervalos.delete(id);

    const { opNum } = contratosPendientes.get(id);
    contratosPendientes.delete(id);

    // Actualizar métricas
    sessionPnL += profit;
    if (status === 'won') {
      consecutiveLosses = 0;
    } else if (status === 'lost') {
      consecutiveLosses += 1;
    }

    // Guardar registro
    resultados.push({
      operacion: opNum,
      contratoID: id,
      estado: status,
      profit: profit,
      acumulado: Number(sessionPnL.toFixed(2))
    });
    logCSV(opNum, id, status, profit, sessionPnL.toFixed(2));
    saveJSON();

    console.log(`💰 Resultado #${opNum}: ${profit} USD | Estado: ${status} | Acumulado: ${sessionPnL.toFixed(2)} USD`);

    // Gestión post-resultado
    if (status === 'lost') {
      // Activar cooldown
      iniciarCooldown();
    } else {
      // Continuar flujo normal
      intentarOperacion();
    }
  }
}

function cerrar() {
  try {
    ws && ws.close();
  } catch (e) {}
}

// Iniciar
conectar();