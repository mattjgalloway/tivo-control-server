'use strict';

const { Router } = require('express');
const { Device } = require('node-tivo');
const { success, failure } = require('../results');

module.exports = function deviceRoutes(tivos) {
    const router = Router();
    const list = tivos.map(({ name, ip, port = 31339 }, index) => ({
        name, ip, port, id: Buffer.from(index + ':' + name).toString('base64')
    }));
    const devices = new Map(list.map(({ id }, index) => [id, new Device(tivos[index])]));
    router.get(['/devices', '/device/list'], (req, res) => res.json(list));
    router.param('deviceId', (req, res, next, id) => {
        req.device = devices.get(id);
        if (!req.device) return res.status(404).json(failure('Device not found'));
        next();
    });

    router.route('/device/:deviceId/state')
        .get(async (req, res) => res.json({ state: await req.device.power() }))
        .post(async (req, res) => {
            const state = req.body?.state;
            if (![true, false, 'true', 'false', 0, 1, '0', '1'].includes(state)) {
                return res.status(400).json(failure('Invalid state'));
            }
            await req.device.setPower([true, 'true', 1, '1'].includes(state));
            res.json(success());
        });

    router.route('/device/:deviceId/channel')
        .get(async (req, res) => {
            const channel = await req.device.channel();
            if (!channel) return res.status(404).json(failure('No current channel'));
            res.json({ channel });
        })
        .post(async (req, res) => {
            const channel = req.body?.channel;
            if (!['number', 'string'].includes(typeof channel) || !/^\d{1,5}$/.test(channel)) {
                return res.status(400).json(failure('Invalid channel'));
            }
            await req.device.tune(channel);
            res.json(success());
        });

    router.use((error, req, res, next) => {
        if (error.status === 400) return next(error);
        res.status(502).json(failure('TiVo request failed'));
    });
    return router;
};
